import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const coreDirectory = fileURLToPath(new URL('../public/core/', import.meta.url));
const source = await readFile(new URL('../public/core/casioemu-core.js', import.meta.url), 'utf8');
const factory = new Function('require', '__dirname', 'module', `${source}\nreturn CasioEmuCoreModule;`)(
  createRequire(import.meta.url), coreDirectory, { exports: {} },
);
const core = await factory({
  wasmBinary: await readFile(new URL('../public/core/casioemu-core.wasm', import.meta.url)),
  print: (text) => { if (process.env.CORE_TEST_VERBOSE) console.log(text); },
  printErr: (text) => { if (!text.includes('Unmapped')) console.error(text); },
});
const text = (ptr) => core.UTF8ToString(ptr);
const error = () => text(core._ce_last_error());
function bytes(value, action) {
  const ptr = core._malloc(Math.max(value.length, 1));
  try { core.HEAPU8.set(value, ptr); return action(ptr); }
  finally { core._free(ptr); }
}
function resource(path, data) {
  bytes(new TextEncoder().encode(`${path}\0`), (name) => bytes(data, (ptr) => {
    assert.equal(core._ce_add_resource(name, ptr, data.length), 0, error());
  }));
}
function load(hardware = 4, changes = []) {
  assert.equal(core._ce_begin_model(), 0);
  const rom = new Uint8Array(hardware >= 9 ? 0x20000 : 0x80000);
  const view = new DataView(rom.buffer);
  for (let i = 0; i < rom.length; i += 2) view.setUint16(i, hardware < 9 ? 0xfe8f : 0, true);
  const words = [[0, 0xdffe], [2, 0x100], [0x100, 0xfe8f], [0x102, 0xf001], [0x104, 0x200],
    [0x106, 0xfe8f], [0x200, 0xfe8f], [0x202, 0xfe1f], ...changes];
  if (hardware < 9) for (const [address, value] of words) view.setUint16(address, value, true);
  else for (const [address, value] of changes) view.setUint16(address * 2, value, true);
  const config = {
    format: 'CasioEmuMsvc.ModelInfo', version: 1, model_name: 'Synthetic debugger fixture',
    // FX-5800P flash occupies the emulator-only keyboard register addresses.
    hardware_id: hardware, csr_mask: 15, real_hardware: hardware === 6, pd_value: 0,
    interface_path: 'skin.svg', board_path: '', rom_path: 'rom.bin', flash_path: hardware === 6 ? 'flash.bin' : '',
    ink_color: { r: 0, g: 0, b: 0 }, enable_new_screen: true, is_sample_rom: false,
    legacy_ko: false, u16_mode: true, large_model: true, ml620_mirroring: false,
    screen_width: 192, screen_height: 64, screen_scale_y: 1,
    sprites: {
      rsd_pixel: { src: { x: 0, y: 0, w: 192, h: 64 }, dest: { x: 0, y: 0, w: 192, h: 64 } },
      rsd_interface: { src: { x: 0, y: 0, w: 200, h: 400 }, dest: { x: 0, y: 0, w: 200, h: 400 } },
    },
    buttons: [{ kiko: 0x11, keyname: '1', rect: { x: 0, y: 0, w: 10, h: 10 } }],
  };
  resource('config.json', new TextEncoder().encode(JSON.stringify(config)));
  resource('rom.bin', rom);
  if (hardware === 6) resource('flash.bin', new Uint8Array(0x80000));
  resource('skin.svg', new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"/>'));
  assert.equal(core._ce_load_model(), 0, error());
}
const registers = () => JSON.parse(text(core._ce_registers_json()));
const reason = () => text(core._ce_stop_reason());
const breaks = () => JSON.parse(text(core._ce_breakpoints_json()));
const disassemble = (address, count = 4) => JSON.parse(text(core._ce_disassemble(address, count)));
async function stopped() {
  const deadline = Date.now() + 3000;
  while (!core._ce_is_paused() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    core._ce_tick_frame();
  }
  assert.equal(core._ce_is_paused(), 1, `did not stop: PC=${core._ce_pc().toString(16)}`);
}
async function step(operation = '_ce_step_into') {
  assert.equal(core[operation](), 0, error());
  await stopped();
}
function read(address, length = 1) {
  return bytes(new Uint8Array(length), (ptr) => {
    assert.equal(core._ce_read_memory(address, length, ptr), length, error());
    return core.HEAPU8.slice(ptr, ptr + length);
  });
}
function write(address, data) {
  bytes(new Uint8Array(data), (ptr) => assert.equal(core._ce_write_memory(address, ptr, data.length), data.length, error()));
}

test('U8 execution breakpoint stops before instruction; resume skips it once', async () => {
  load();
  assert.equal(core._ce_has_native_debugger(), 1);
  assert.equal(core._ce_add_execution_breakpoint(0x100), 0);
  assert.deepEqual(breaks().execution, [0x100]);
  assert.equal(core._ce_continue(), 0);
  await stopped();
  assert.equal(core._ce_pc(), 0x100);
  assert.equal(reason(), 'execution-breakpoint');
  await step();
  assert.equal(core._ce_pc(), 0x102);
  assert.equal(reason(), 'step');
  assert.equal(core._ce_remove_execution_breakpoint(0x100), 0);
  assert.deepEqual(breaks().execution, []);
});
test('U8 Into / Over / Out follow a real call and return', async () => {
  load();
  await step(); assert.equal(core._ce_pc(), 0x102);
  await step('_ce_step_over'); assert.equal(core._ce_pc(), 0x106);
  assert.equal(reason(), 'step-over');
  assert.equal(core._ce_reset(), 0);
  await step(); await step(); assert.equal(core._ce_pc(), 0x200);
  const stack = JSON.parse(text(core._ce_stack_json()));
  assert.equal(stack[0].address, 0x200);
  assert.equal(stack[0].returnAddress, 0x106);
  await step('_ce_step_out'); assert.equal(core._ce_pc(), 0x106);
  assert.equal(reason(), 'step-out');
  assert.notEqual(core._ce_step_out(), 0);
  assert.match(error(), /no active call frame/);
});
test('U8 Over follows nested calls with saved LR', async () => {
  load(4, [[0x200, 0xf8ce], [0x202, 0xf001], [0x204, 0x300], [0x206, 0xf88e], [0x208, 0xfe1f], [0x300, 0xfe8f], [0x302, 0xfe1f]]);
  await step(); await step('_ce_step_over');
  assert.equal(core._ce_pc(), 0x106);
});
test('U8 prefixed instructions are one logical step; memory ignores current DSR', async () => {
  load(4, [[0x100, 0xe301], [0x102, 0x002a]]);
  write(0xd000, [0x12]);
  await step();
  assert.equal(core._ce_pc(), 0x104);
  assert.equal(registers().r0, 0x2a);
  assert.deepEqual([...read(0xd000)], [0x12]);
});
test('U8 memory watchpoint completes the write and debugger reads do not hit it', async () => {
  load(4, [[0x100, 0x002a], [0x102, 0x9011], [0x104, 0xd000]]);
  assert.equal(core._ce_add_memory_breakpoint(0xd000, 1, 0, 0, 255, 0), 0);
  read(0xd000); write(0xd000, [0]);
  assert.equal(breaks().memory[0].hitCount, 0);
  assert.equal(core._ce_continue(), 0); await stopped();
  assert.equal(core._ce_pc(), 0x106);
  assert.equal(reason(), 'memory-breakpoint');
  assert.equal(read(0xd000)[0], 0x2a);
  assert.equal(breaks().memory[0].hitCount, 1);
  assert.equal(core._ce_remove_memory_breakpoint(0xd000, 1), 0);
});
test('U8 disassembly uses actual words, lengths, and registers', () => {
  load();
  const lines = disassemble(0x100, 3);
  assert.deepEqual(lines.map((line) => line.address), [0x100, 0x102, 0x106]);
  assert.equal(lines[0].bytes, '8FFE');
  assert.equal(lines[1].bytes, '01F00002');
  for (const name of ['csr', 'ea', 'lr']) assert.equal(typeof registers()[name], 'number');
  assert.notEqual(core._ce_add_execution_breakpoint(0x101), 0);
  assert.notEqual(core._ce_add_execution_breakpoint(0x100000), 0);
  bytes(new Uint8Array(4), (ptr) => assert.equal(core._ce_read_memory(0xffffff, 4, ptr), -2));
});
test('U8 Run-to / reset and snapshots preserve breakpoint configuration', async () => {
  load();
  assert.equal(core._ce_run_to(0x106), 0); await stopped();
  assert.equal(core._ce_pc(), 0x106); assert.equal(reason(), 'run-to');
  assert.equal(core._ce_add_execution_breakpoint(0x100), 0);
  assert.equal(core._ce_save_snapshot(), 0, error());
  const snapshot = core.HEAPU8.slice(core._ce_snapshot_ptr(), core._ce_snapshot_ptr() + core._ce_snapshot_len());
  assert.equal(core._ce_reset(), 0);
  assert.deepEqual(breaks().execution, [0x100]);
  bytes(snapshot, (ptr) => assert.equal(core._ce_restore_snapshot(ptr, snapshot.length), 0, error()));
  assert.equal(core._ce_pc(), 0x106);
  await step(); assert.equal(core._ce_pc(), 0x108);
});
test('unmapped physical keys are not reported as handled', () => {
  load();
  assert.equal(core._ce_handle_key(0x100fffff, 1), 1);
  assert.equal(core._ce_bind_key(49, 0x11), 0);
  assert.equal(core._ce_handle_key(49, 1), 0);
  assert.equal(core._ce_handle_key(49, 0), 0);
});
test('EPS and T4x use word disassembly addresses and safe ROM boundaries', () => {
  for (const hardware of [9, 13]) {
    load(hardware);
    const pc = core._ce_pc();
    const lines = disassemble(pc, 3);
    assert.deepEqual(lines.map((line) => line.address), [pc, pc + 1, pc + 2]);
    assert(lines.every((line) => /^[0-9A-F]{4}$/.test(line.bytes)));
    assert.doesNotThrow(() => disassemble(hardware === 9 ? 0x3ffff : 0xffff, 16));
  }
});

for (const hardware of [9, 13]) {
  test(`${hardware === 9 ? 'EPS' : 'T4x'} breakpoints, Into, Over, Out, and Continue`, async () => {
    const call = hardware === 9 ? [[0, 0x0030], [1, 0x10], [0x10, 0], [0x11, 0x2bfe]]
      : [[0, 0x9010], [0x10, 0], [0x11, 0x0300]];
    const fallthrough = hardware === 9 ? 2 : 1;
    load(hardware, call);
    assert.equal(core._ce_add_execution_breakpoint(0), 0);
    core._ce_continue(); await stopped();
    assert.equal(core._ce_pc(), 0); assert.equal(reason(), 'execution-breakpoint');
    await step('_ce_step_over');
    assert.equal(core._ce_pc(), fallthrough);
    assert.equal(core._ce_reset(), 0);
    await step(); assert.equal(core._ce_pc(), 0x10);
    await step('_ce_step_out'); assert.equal(core._ce_pc(), fallthrough);
    assert.equal(core._ce_remove_execution_breakpoint(0), 0);
    core._ce_pause(1);
  });
}
test('a restored U8 call frame can still Step Out', async () => {
  load(); await step(); await step();
  assert.equal(core._ce_pc(), 0x200);
  assert.equal(core._ce_save_snapshot(), 0);
  const saved = core.HEAPU8.slice(core._ce_snapshot_ptr(), core._ce_snapshot_ptr() + core._ce_snapshot_len());
  core._ce_reset();
  bytes(saved, (ptr) => assert.equal(core._ce_restore_snapshot(ptr, saved.length), 0, error()));
  await step('_ce_step_out'); assert.equal(core._ce_pc(), 0x106);
});

test('U8 Over survives a software interrupt inside the called function', async () => {
  load(4, [[0x82, 0x300], [0x200, 0xe501], [0x202, 0xfe1f], [0x300, 0xfe8f], [0x302, 0xfe0f]]);
  await step();
  await step('_ce_step_over');
  assert.equal(core._ce_pc(), 0x106);
});
for (const hardware of [3, 5, 6, 7, 8]) {
  test(`U8-family hardware ${hardware} exposes functioning execution controls`, async () => {
    load(hardware);
    await step(); assert.equal(core._ce_pc(), 0x102);
    await step('_ce_step_over'); assert.equal(core._ce_pc(), 0x106);
  });
}

test('U8 read watchpoints honor comparison and skip counts', async () => {
  load(4, [[0x100, 0x9010], [0x102, 0xd000], [0x104, 0x9010], [0x106, 0xd000]]);
  write(0xd000, [0xab]);
  assert.equal(core._ce_add_memory_breakpoint(0xd000, 0, 1, 0xa0, 0xf0, 1), 0);
  core._ce_continue(); await stopped();
  assert.equal(core._ce_pc(), 0x108);
  assert.equal(reason(), 'memory-breakpoint');
  assert.equal(breaks().memory[0].hitCount, 2);
  read(0xd000); assert.equal(breaks().memory[0].hitCount, 2);
});
test('long Over operations return control immediately and can be paused', () => {
  load(4, [[0x100, 0xf001], [0x102, 0x200], [0x200, 0xf000], [0x202, 0x200]]);
  const before = Date.now();
  assert.equal(core._ce_step_over(), 0);
  assert(Date.now() - before < 1000);
  assert.equal(core._ce_pause(1), 0);
  const pc = core._ce_pc(); core._ce_tick_frame();
  assert.equal(core._ce_pc(), pc);
  assert.equal(core._ce_is_paused(), 1);
});
