import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

describe("model storage migration", () => {
  it("migrates legacy Base64 records into binary payloads and metadata", async () => {
    const factory = new IDBFactory();
    vi.stubGlobal("indexedDB", factory);

    const request = factory.open("casio-emu-web", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("models");
    };
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction("models", "readwrite");
    transaction.objectStore("models").put({
      record: {
        id: "legacy",
        name: "Legacy Model",
        hardwareName: "ClassWiz",
        hardwareId: 4,
        source: "json",
        importedAt: 1,
        updatedAt: 1,
        manifest: { modelName: "Legacy Model", interfacePath: "skin.svg" },
        bytes: 2,
        romHash: "hash",
        gameBufferSupported: false,
      },
      files: { "rom.bin": "AP8=" },
      fileTypes: { "rom.bin": "application/octet-stream" },
    }, "legacy");
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
    vi.resetModules();

    const storage = await import("./storage");
    const listed = await storage.listModels();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: "legacy", name: "Legacy Model", files: [] });

    const loaded = await storage.getModel("legacy");
    expect([...loaded!.files[0].bytes]).toEqual([0, 255]);
    expect(loaded!.files[0].type).toBe("application/octet-stream");
  });
});
