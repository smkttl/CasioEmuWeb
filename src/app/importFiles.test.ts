import { afterEach, describe, expect, it, vi } from "vitest";
import { importUrl } from "./importFiles";

const encoder = new TextEncoder();

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u16(value: number) {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u32(value: number) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function modelZip() {
  const files = [
    ["config.json", JSON.stringify({
      format: "CasioEmuMsvc.ModelInfo",
      version: 1,
      model_name: "Downloaded Model",
      hardware_id: 4,
      csr_mask: 0x1234,
      real_hardware: true,
      pd_value: 0,
      interface_path: "skin.svg",
      board_path: "",
      rom_path: "rom.bin",
      flash_path: "",
      ink_color: { r: 8, g: 20, b: 30 },
      enable_new_screen: true,
      is_sample_rom: false,
      legacy_ko: false,
      u16_mode: true,
      large_model: true,
      ml620_mirroring: false,
      screen_width: 192,
      screen_height: 63,
      screen_scale_y: 1,
      sprites: {},
      buttons: [{ kiko: 49, keyname: "1", rect: { x: 0, y: 0, w: 10, h: 10 } }],
    })],
    ["skin.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"/>'],
    ["rom.bin", "rom"],
  ] as const;
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(text);
    const checksum = crc32(data);
    const localChunk = new Uint8Array([
      ...u32(0x04034b50), ...u16(20), ...u16(0x800), ...u16(0), ...u16(0), ...u16(0),
      ...u32(checksum), ...u32(data.length), ...u32(data.length), ...u16(nameBytes.length),
      ...u16(0), ...nameBytes, ...data,
    ]);
    const centralChunk = new Uint8Array([
      ...u32(0x02014b50), ...u16(0x031e), ...u16(20), ...u16(0x800), ...u16(0), ...u16(0),
      ...u16(0), ...u32(checksum), ...u32(data.length), ...u32(data.length),
      ...u16(nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0),
      ...u32(offset), ...nameBytes,
    ]);
    local.push(localChunk);
    central.push(centralChunk);
    offset += localChunk.length;
  }
  const directorySize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = new Uint8Array([
    ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length),
    ...u32(directorySize), ...u32(offset), ...u16(0),
  ]);
  const chunks = [...local, ...central, end];
  const output = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let cursor = 0;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

afterEach(() => vi.unstubAllGlobals());

describe("model URL download", () => {
  it("downloads and validates a model ZIP without credentials", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(modelZip(), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const preview = await importUrl("https://example.com/models/calculator.zip");

    expect(preview.record.name).toBe("Downloaded Model");
    expect(fetchMock).toHaveBeenCalledWith(
      new URL("https://example.com/models/calculator.zip"),
      expect.objectContaining({
        credentials: "omit",
        mode: "cors",
        redirect: "follow",
      }),
    );
  });

  it("reports download, extraction, and validation stages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(modelZip(), { status: 200 })),
    );
    const stages: string[] = [];

    await importUrl(
      "https://example.com/models/calculator.zip",
      undefined,
      undefined,
      (stage) => stages.push(stage),
    );

    expect(stages).toEqual(
      expect.arrayContaining([
        "Connecting to example.com…",
        "Reading calculator.zip…",
        "Reading ZIP directory…",
        "Extracting config.json (1/3)…",
        "Extracting skin.svg (2/3)…",
        "Extracting rom.bin (3/3)…",
        "Validating model configuration…",
      ]),
    );
    expect(stages.some((stage) => stage.startsWith("Downloading model ZIP…"))).toBe(true);
    expect(stages.at(-1)).toBe("Validating model configuration…");
  });

  it("rejects unsupported protocols and HTTP errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(importUrl("file:///tmp/model.zip")).rejects.toThrow("Only HTTP and HTTPS");
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(importUrl("https://example.com/missing.zip")).rejects.toThrow("HTTP 404");
  });

  it("reports the failing stage and browser error when the connection is blocked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
    );
    const stages: string[] = [];

    await expect(
      importUrl(
        "https://example.com/models/calculator.zip",
        undefined,
        undefined,
        (stage) => stages.push(stage),
      ),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/Could not connect to example\.com.*Failed to fetch/),
      directDownloadUrl: "https://example.com/models/calculator.zip",
    });
    expect(stages).toEqual(["Connecting to example.com…"]);
  });

  it("reports how much was downloaded when the response stream breaks", async () => {
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: () => {
              reads += 1;
              return reads === 1
                ? Promise.resolve({ done: false, value: new Uint8Array([1, 2, 3]) })
                : Promise.reject(new TypeError("Connection dropped"));
            },
            releaseLock: vi.fn(),
            cancel: vi.fn().mockResolvedValue(undefined),
          }),
        },
      }),
    );

    await expect(
      importUrl("https://example.com/models/calculator.zip"),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/interrupted after 3 B.*Connection dropped/),
      directDownloadUrl: "https://example.com/models/calculator.zip",
    });
  });

  it("times out a stalled download", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: URL, options?: RequestInit) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
      ),
    );

    await expect(importUrl("https://example.com/slow.zip", undefined, 10)).rejects.toThrow(
      "timed out",
    );
  });
});
