import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRecord } from "./types";

const record = {
  files: [], manifest: { inkColor: { r: 0, g: 0, b: 0 } },
} as unknown as ModelRecord;
let paused = true;
let ticks: Array<FrameRequestCallback> = [];
let fake: Record<string, unknown>;

beforeEach(() => {
  vi.resetModules();
  paused = true;
  ticks = [];
  fake = {
    HEAPU8: new Uint8Array(1024),
    UTF8ToString: () => JSON.stringify({ capabilities: { debugger: true } }),
    _ce_model_info_json: () => 1,
    _ce_begin_model: () => 0, _ce_load_model: () => 0,
    _ce_set_display_color: () => {}, _ce_tick_frame: vi.fn(),
    _ce_shutdown: vi.fn(), _ce_start: () => { paused = false; return 0; },
    _ce_pause: (value: number) => { paused = Boolean(value); return 0; },
    _ce_step_into: () => { paused = false; return 0; },
    _ce_is_paused: () => Number(paused),
  };
  vi.stubGlobal("__casioLifecycleModule", fake);
  vi.stubGlobal("fetch", vi.fn(async (url: URL) => url.pathname.endsWith(".js")
    ? new Response("var CasioEmuCoreModule = async () => globalThis.__casioLifecycleModule;")
    : new Response(new ArrayBuffer(0))));
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => { ticks.push(callback); return ticks.length; }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("WASM session lifecycle", () => {
  it("waits for a native step to stop instead of resolving when it is armed", async () => {
    const { WasmEmulatorCore } = await import("./wasm");
    const core = new WasmEmulatorCore();
    await core.loadModel(record);
    let completed = false;
    const step = core.stepInto().then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    ticks.shift()!(0);
    await Promise.resolve();
    expect(completed).toBe(false);
    paused = true;
    ticks.shift()!(16);
    await step;
    expect(completed).toBe(true);
    core.dispose();
  });

  it("cancels pending stepping when Pause is pressed", async () => {
    const { WasmEmulatorCore } = await import("./wasm");
    const core = new WasmEmulatorCore();
    await core.loadModel(record);
    const step = core.stepInto();
    const rejection = expect(step).rejects.toMatchObject({ name: "AbortError" });
    core.pause(true);
    await rejection;
    expect(paused).toBe(true);
    core.dispose();
  });

  it("does not let a disposed animation callback tick a new model", async () => {
    const { WasmEmulatorCore } = await import("./wasm");
    const core = new WasmEmulatorCore();
    await core.loadModel(record);
    await core.start();
    const oldTick = ticks.shift()!;
    core.dispose();
    await core.loadModel(record);
    await core.start();
    const calls = (fake._ce_tick_frame as ReturnType<typeof vi.fn>).mock.calls.length;
    oldTick(16);
    expect((fake._ce_tick_frame as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(calls);
    core.dispose();
  });

  it("does not resurrect a model disposed during module loading", async () => {
    const { WasmEmulatorCore } = await import("./wasm");
    const core = new WasmEmulatorCore();
    const loading = core.loadModel(record);
    const rejection = expect(loading).rejects.toMatchObject({ name: "AbortError" });
    core.dispose();
    await rejection;
    expect(core.coreReady).toBe(false);
  });
});
