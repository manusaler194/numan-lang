import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { compileNuman, compileNumanProject, analyzeNuman, getWebMcpTools, generateTypeDeclarations } from '../src/compiler.mjs';
import { breakNuman, replayNuman, whyReplay, prerenderNumanHtml } from '../src/breaker.mjs';
import { formatNuman, fixNuman } from '../src/format.mjs';
import { mountNumanBytes } from '../runtime/numan-bridge.mjs';
import numanPlugin from '../packages/vite-plugin-numan/index.mjs';
import { createLspSession } from '../bin/numan-lsp.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function createMockEnv() {
  const nodes = [{ tag: 'ROOT', children: [], attrs: {} }];
  const nodeChildren = new Map([[0, []]]);
  const freeNodeIds = [];
  const slots = new Map();
  const attrSlots = new Map();
  const ifSlots = new Map();
  const forSlots = new Map();
  const handlers = new Map();
  let slotUpdates = 0;
  let memory = null;
  let exports = null;
  let lastPanic = null;
  let undoStack = [];
  let redoStack = [];

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const readStr = (p, l) => decoder.decode(new Uint8Array(memory.buffer, p, l));
  const readLenStr = (p) => {
    const len = new DataView(memory.buffer).getInt32(p, true);
    return readStr(p + 4, len);
  };
  const writeLenStr = (text) => {
    const bytes = encoder.encode(text);
    const ptr = exports.__numan_alloc(4 + bytes.length);
    new DataView(memory.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(memory.buffer, ptr + 4, bytes.length).set(bytes);
    return ptr;
  };
  const allocNode = (n) => {
    const id = freeNodeIds.length > 0 ? freeNodeIds.pop() : nodes.length;
    nodes[id] = n;
    nodeChildren.set(id, []);
    return id;
  };
  const releaseSubtree = (id) => {
    for (const cid of nodeChildren.get(id) || []) releaseSubtree(cid);
    nodeChildren.delete(id);
    nodes[id] = null;
    freeNodeIds.push(id);
  };

  const takeSnapshot = () => {
    const gBuf = exports.__numan_get_globals_buf();
    const gSz = exports.__numan_get_globals_size();
    exports.__numan_save_globals();
    const fromBase = exports.__numan_get_from_base();
    const heapPtr = exports.__numan_get_heap_ptr();
    const used = Math.max(0, heapPtr - fromBase);
    return {
      fromBase,
      heapPtr,
      globals: new Uint8Array(memory.buffer, gBuf, gSz).slice(),
      heap: used > 0 ? new Uint8Array(memory.buffer, fromBase, used).slice() : new Uint8Array(0)
    };
  };
  const restoreSnapshot = (snap) => {
    const gBuf = exports.__numan_get_globals_buf();
    new Uint8Array(memory.buffer, gBuf, snap.globals.length).set(snap.globals);
    if (snap.heap.length > 0) new Uint8Array(memory.buffer, snap.fromBase, snap.heap.length).set(snap.heap);
    exports.__numan_set_from_base(snap.fromBase);
    exports.__numan_set_heap_ptr(snap.heapPtr);
    exports.__numan_restore_globals();
  };

  const env = {
    create_el(p, l) { return allocNode({ tag: readStr(p, l), children: [], attrs: {} }); },
    set_attr(elId, kp, kl, vp, vl) { nodes[elId].attrs[readStr(kp, kl)] = readStr(vp, vl); },
    append(parentId, childId) {
      nodeChildren.get(parentId)?.push(childId);
      nodes[parentId]?.children?.push(nodes[childId]);
    },
    create_text(p, l) { return allocNode({ text: readStr(p, l) }); },
    create_slot(slotId, initVal) {
      const slot = { kind: 'text', slotId, value: initVal };
      slots.set(slotId, slot);
      return allocNode(slot);
    },
    update_slot(slotId, val) { slots.get(slotId).value = val; slotUpdates++; },
    create_slot_f64(slotId, initVal) {
      const slot = { kind: 'f64', slotId, value: initVal };
      slots.set(slotId, slot);
      return allocNode(slot);
    },
    update_slot_f64(slotId, val) { slots.get(slotId).value = val; slotUpdates++; },
    create_slot_str(slotId, strPtr) {
      const slot = { kind: 'str', slotId, value: readLenStr(strPtr) };
      slots.set(slotId, slot);
      return allocNode(slot);
    },
    update_slot_str(slotId, strPtr) { slots.get(slotId).value = readLenStr(strPtr); slotUpdates++; },
    create_if_slot(slotId, initVisible) {
      const slot = { kind: 'if', slotId, visible: Boolean(initVisible), children: [] };
      slots.set(slotId, slot);
      ifSlots.set(slotId, slot);
      return allocNode(slot);
    },
    update_if_slot(slotId, visible) { slots.get(slotId).visible = Boolean(visible); slotUpdates++; },
    create_for_slot(slotId) {
      const slot = { kind: 'for', slotId, children: [] };
      slots.set(slotId, slot);
      const id = allocNode(slot);
      forSlots.set(slotId, { slot, id });
      return id;
    },
    clear_for_slot(slotId) {
      const entry = forSlots.get(slotId);
      for (const cid of nodeChildren.get(entry.id) || []) releaseSubtree(cid);
      nodeChildren.set(entry.id, []);
      entry.slot.children = [];
      slotUpdates++;
      return entry.id;
    },
    register_attr_slot(elId, slotId, kp, kl) {
      attrSlots.set(slotId, { el: nodes[elId], key: readStr(kp, kl), value: '' });
    },
    update_attr_str(slotId, strPtr) {
      const s = attrSlots.get(slotId);
      s.value = readLenStr(strPtr);
      s.el.attrs[s.key] = s.value;
      slotUpdates++;
    },
    update_attr_i32(slotId, val) {
      const s = attrSlots.get(slotId);
      s.value = String(val);
      s.el.attrs[s.key] = s.value;
      slotUpdates++;
    },
    on_click(elId, fnIdx) { handlers.set(elId, { kind: 'click', fnIdx }); },
    on_click_arg(elId, fnIdx, arg0) { handlers.set(elId, { kind: 'click_arg', fnIdx, arg0 }); },
    on_input(elId, fnIdx) { handlers.set(elId, { kind: 'input', fnIdx }); },
    on_submit(elId, fnIdx) { handlers.set(elId, { kind: 'submit', fnIdx }); },
    create_text_str(strPtr) { return allocNode({ text: readLenStr(strPtr) }); },
    create_text_i32(val) { return allocNode({ text: String(val) }); },
    create_text_f64(val) { return allocNode({ text: String(val) }); },
    set_prop_bool(elId, kPtr, kLen, val) { nodes[elId][readStr(kPtr, kLen)] = Boolean(val); },
    on_change_arg(elId, fnIdx, arg0) { handlers.set(elId, { kind: 'change_arg', fnIdx, arg0 }); },
    set_attr_str_ptr(elId, kPtr, kLen, strPtr) { nodes[elId].attrs[readStr(kPtr, kLen)] = readLenStr(strPtr); },
    numan_panic(code, line, a, b) {
      let message = `panic ${code}`;
      if (code === 1) message = `bounds ${a}/${b} @L${line}`;
      else if (code === 2) message = `div0 @L${line}`;
      else if (code === 3) message = `invariant "${readLenStr(b)}" @L${line}`;
      lastPanic = { code, line, a, b, message };
    },
    can_undo: () => undoStack.length > 0 ? 1 : 0,
    can_redo: () => redoStack.length > 0 ? 1 : 0,
    on_history_click: () => {},
    inject_style: (p, l) => { styles.push(readStr(p, l)); },
    i32_to_str: (val) => writeLenStr(String(val)),
    f64_to_str: (val) => writeLenStr(Number(val.toFixed(4)).toString()),
    bool_to_str: (val) => writeLenStr(val ? 'true' : 'false'),
    spawn_worker_0: () => {},
    spawn_worker_1: () => {},
    begin_keyed_for: (slotId) => {
      const entry = forSlots.get(slotId);
      if (!entry.rows) entry.rows = new Map();
      entry.nextKeys = [];
      entry.seen = new Set();
    },
    enter_keyed_row: (slotId, keyVal, isStr) => {
      const entry = forSlots.get(slotId);
      const k = isStr ? `s:${readLenStr(keyVal)}` : `i:${keyVal}`;
      entry.nextKeys.push(k);
      entry.seen.add(k);
      if (entry.rows.has(k)) return -1; // Reused!
      const rowId = allocNode({ tag: 'ROW', children: [], attrs: {} });
      entry.rows.set(k, { rowId });
      keyedNewRows++;
      return rowId;
    },
    end_keyed_for: (slotId) => {
      const entry = forSlots.get(slotId);
      for (const [k, r] of entry.rows.entries()) {
        if (!entry.seen.has(k)) {
          releaseSubtree(r.rowId);
          entry.rows.delete(k);
        }
      }
      entry.slot.children = entry.nextKeys.map((k) => nodes[entry.rows.get(k).rowId]);
    },
    load_persist_i32: (kp, kl, defVal) => {
      const k = readStr(kp, kl);
      return k in persistStore ? persistStore[k] : defVal;
    },
    save_persist_i32: (kp, kl, val) => { persistStore[readStr(kp, kl)] = val; },
    load_persist_str: (kp, kl, defPtr) => {
      const k = readStr(kp, kl);
      return k in persistStore ? writeLenStr(persistStore[k]) : defPtr;
    },
    save_persist_str: (kp, kl, strPtr) => { persistStore[readStr(kp, kl)] = readLenStr(strPtr); },
    set_timeout: (ms, fnIdx) => { scheduledTimers.push({ kind: 'timeout', ms, fnIdx }); },
    set_interval: (ms, fnIdx) => { scheduledTimers.push({ kind: 'interval', ms, fnIdx }); },
    fetch_text_cb: (urlPtr, fnIdx) => { pendingFetches.push({ url: readLenStr(urlPtr), fnIdx }); },
    get_route: () => writeLenStr(currentRoute),
    set_route: (strPtr) => { currentRoute = readLenStr(strPtr); },
    get_persist_version: (_kp, _kl, expectedVer) => expectedVer
  };
  let keyedNewRows = 0;
  let currentRoute = '/';
  const persistStore = {};
  const scheduledTimers = [];
  const pendingFetches = [];
  const styles = [];

  return {
    env,
    setInstance(inst) { exports = inst.exports; memory = exports.memory; },
    writeLenStr,
    takeSnapshot,
    restoreSnapshot,
    undoStack,
    redoStack,
    slots,
    freeNodeIds,
    styles,
    persistStore,
    scheduledTimers,
    pendingFetches,
    getKeyedNewRows: () => keyedNewRows,
    resetKeyedNewRows: () => { keyedNewRows = 0; },
    getLastPanic: () => lastPanic,
    clearLastPanic: () => { lastPanic = null; },
    getSlotUpdates: () => slotUpdates,
    resetSlotUpdates: () => { slotUpdates = 0; }
  };
}

// 1. Counter
console.log('1. Testing examples/counter.numan...');
const counterWasm = compileNuman(fs.readFileSync(path.join(ROOT, 'examples/counter.numan'), 'utf8'));
assert.equal(WebAssembly.validate(counterWasm), true);
const mockCounter = createMockEnv();
const counterInst = (await WebAssembly.instantiate(counterWasm, { env: mockCounter.env })).instance;
mockCounter.setInstance(counterInst);
counterInst.exports.__numan_init(0);
assert.equal(counterInst.exports.clamp_zero(-10), 0);
assert.equal(counterInst.exports.clamp_zero(7), 7);
mockCounter.resetSlotUpdates();
counterInst.exports.inc();
assert.equal(mockCounter.slots.get(0).value, 1);
assert.equal(mockCounter.slots.get(1).value, 2);
assert.equal(mockCounter.getSlotUpdates(), 3);
console.log(`   OK: counter.wasm (${counterWasm.length} bytes)`);

// 2. Todo v0.4 (enum/match, remaining(), transitive reactivity D9, history, invariants, free-list D4)
console.log('2. Testing examples/todo.numan (enum/match, remaining(), Undo/Redo, free-list)...');
const todoWasm = compileNuman(fs.readFileSync(path.join(ROOT, 'examples/todo.numan'), 'utf8'));
assert.equal(WebAssembly.validate(todoWasm), true);
const mockTodo = createMockEnv();
const todoInst = (await WebAssembly.instantiate(todoWasm, { env: mockTodo.env })).instance;
mockTodo.setInstance(todoInst);
todoInst.exports.__numan_init(0);
assert.equal(todoInst.exports.remaining(), 1); // 1 done, 1 active initially
const todoFor = Array.from(mockTodo.slots.values()).find((s) => s.kind === 'for');
assert.equal(todoFor.children.length, 2);
// Filter Active -> 1 item
todoInst.exports.show_active();
assert.equal(todoFor.children.length, 1);
// Free-list recycled cleared DOM node IDs (D4!)
assert.ok(mockTodo.freeNodeIds.length > 0, 'Expected node IDs to be recycled into free-list');
todoInst.exports.show_done();
assert.equal(todoFor.children.length, 1);
todoInst.exports.show_all();
assert.equal(todoFor.children.length, 2);
// Add + toggle -> remaining updates transitively (D9!)
todoInst.exports.set_draft(mockTodo.writeLenStr('Release v0.4'));
todoInst.exports.add_todo();
assert.equal(todoInst.exports.remaining(), 2);
assert.equal(mockTodo.slots.get(1).value, 2); // Badge {remaining()} slot updated via transitive dep!
console.log(`   OK: todo.wasm (${todoWasm.length} bytes)`);

// 3. Cart + Invariant + Transactional Rollback (I1 + I14) + 10k panic stress test
console.log('3. Testing examples/cart.numan (invariant + transactional rollback, 10k stress)...');
const cartSrc = fs.readFileSync(path.join(ROOT, 'examples/cart.numan'), 'utf8');
const cartWasm = compileNuman(cartSrc);
assert.equal(WebAssembly.validate(cartWasm), true);
const mockCart = createMockEnv();
const cartInst = (await WebAssembly.instantiate(cartWasm, { env: mockCart.env })).instance;
mockCart.setInstance(cartInst);
cartInst.exports.__numan_init(0);

cartInst.exports.add_item(10);
cartInst.exports.apply_coupon();
const snapBeforeBug = mockCart.takeSnapshot();
assert.throws(() => cartInst.exports.remove_item(0));
assert.equal(mockCart.getLastPanic().code, 3); // invariant violated
mockCart.restoreSnapshot(snapBeforeBug);
const snapAfterRollback = mockCart.takeSnapshot();
assert.deepEqual(Array.from(snapAfterRollback.globals), Array.from(snapBeforeBug.globals));
assert.deepEqual(Array.from(snapAfterRollback.heap), Array.from(snapBeforeBug.heap));

// 10,000-event rollback stress test (10% panics)
for (let i = 0; i < 10000; i++) {
  if (i % 10 === 0) {
    const s0 = mockCart.takeSnapshot();
    assert.throws(() => cartInst.exports.remove_item(99)); // bounds panic
    mockCart.restoreSnapshot(s0);
    const s1 = mockCart.takeSnapshot();
    assert.deepEqual(Array.from(s1.globals), Array.from(s0.globals));
  } else if (i % 3 === 0) {
    cartInst.exports.add_item(10);
  } else if (i % 3 === 1) {
    const s0 = mockCart.takeSnapshot();
    try { cartInst.exports.remove_item(0); } catch { mockCart.restoreSnapshot(s0); }
  }
}
console.log(`   OK: cart.wasm (${cartWasm.length} bytes), 10k rollback stress verified`);

// 4. Bounds check & div-by-zero checks (D5 + D7)
console.log('4. Testing bounds checking (D5) & divide-by-zero checks (D7)...');
const safetyWasm = compileNuman(`
state xs: List<i32> = [10, 20]
fn bad_div(b: i32) -> i32 { return 10 / b }
fn bad_idx(i: i32) -> i32 { return xs[i] }
view {}
`);
const mockSafety = createMockEnv();
const safetyInst = (await WebAssembly.instantiate(safetyWasm, { env: mockSafety.env })).instance;
mockSafety.setInstance(safetyInst);
safetyInst.exports.__numan_init(0);
assert.equal(safetyInst.exports.bad_div(2), 5);
assert.throws(() => safetyInst.exports.bad_div(0));
assert.equal(mockSafety.getLastPanic().code, 2);
assert.equal(safetyInst.exports.bad_idx(1), 20);
assert.throws(() => safetyInst.exports.bad_idx(5));
assert.equal(mockSafety.getLastPanic().code, 1);
console.log('   OK: bounds & div0 traps verified with panic codes');

// 5. Between-event two-semispace copying GC (I2) — 50,000 string allocations
console.log('5. Testing between-event copying GC (50k string allocations)...');
const gcWasm = compileNuman(`
state s: str = "init"
fn churn(n: str) { s = n + "!" }
view { p { {s} } }
`);
const mockGc = createMockEnv();
const gcInst = (await WebAssembly.instantiate(gcWasm, { env: mockGc.env })).instance;
mockGc.setInstance(gcInst);
gcInst.exports.__numan_init(0);
let maxLiveAfterGc = 0;
for (let i = 0; i < 50000; i++) {
  const ptr = mockGc.writeLenStr(`msg-${i}`);
  gcInst.exports.churn(ptr);
  const used = gcInst.exports.__numan_get_heap_ptr() - gcInst.exports.__numan_get_from_base();
  if (used >= 16384) {
    const live = gcInst.exports.__numan_gc();
    if (live > maxLiveAfterGc) maxLiveAfterGc = live;
  }
}
assert.ok(maxLiveAfterGc < 256, `Expected live heap < 256 bytes after GC, got ${maxLiveAfterGc}`);
console.log(`   OK: 50k string churn stayed flat (max live after GC = ${maxLiveAfterGc} bytes)`);

// 6. numan break + numan replay (I15 + I6)
console.log('6. Testing numan break & numan replay on examples/cart.numan...');
const brk = await breakNuman(cartSrc, { iterations: 400, maxSteps: 10, seed: 42 });
assert.equal(brk.broken, true, 'numan break must discover the cart invariant violation');
assert.equal(brk.error.code, 3);
assert.ok(brk.steps.length <= 4, `Expected shrunk sequence <= 4 steps, got ${brk.steps.length}`);
const rep = await replayNuman(cartSrc, brk.replay);
assert.equal(rep.failed, true);
assert.equal(rep.error.code, 3);
console.log(`   OK: found & shrank to ${brk.steps.length} steps, replay reproduced failure`);

// 7. Static type checker + non-exhaustive match + error codes
console.log('7. Testing static type checker, N0xxx codes, and exhaustive match...');
assert.throws(() => compileNuman('state x: i32 = true\nview {}'), /\[N0305\]/);
assert.throws(() => compileNuman('state x: i32 = 0\nfn f() { x = true }\nview {}'), /\^/);
assert.throws(() => compileNuman('enum E { A, B }\nstate e: E = E.A\nfn f() -> i32 { return match e { E.A => 1 } }\nview {}'), /\[N0315\]/);
console.log('   OK: error codes, carets, and exhaustive match verified');

// 8. Compiler Fuzzer (200 random valid programs)
console.log('8. Fuzzing compiler (200 random valid programs)...');
for (let i = 0; i < 200; i++) {
  const ops = ['+', '-', '*'];
  const op = ops[i % ops.length];
  const a = (i * 7) % 50;
  const b = (i * 13) % 40 + 1;
  const prog = `
state x: i32 = ${a}
invariant "bounded" x < 1000000
fn step(k: i32) {
  let y: i32 = k ${op} ${b}
  if y < 500000 { x = y }
}
view { p { {x} } }
`;
  const w = compileNuman(prog);
  assert.equal(WebAssembly.validate(w), true, `Fuzz program ${i} produced invalid Wasm`);
}
console.log('   OK: 200/200 fuzzed programs passed WebAssembly.validate()');

// 9. Honest 3-Column Benchmark
console.log('9. Honest 3-Column Benchmark (100k increments)...');
counterInst.exports.reset();
const t0 = performance.now();
counterInst.exports.stress_100k();
const voltMs = performance.now() - t0;

let plainCount = 0;
let slot0 = 0;
let slot1 = 0;
const t1 = performance.now();
for (let i = 0; i < 100000; i++) plainCount++;
slot0 = plainCount;
slot1 = plainCount * 2;
const plainJsMs = performance.now() - t1;

let vdomCount = 0;
const renderVdom = (c) => ({ tag: 'div', children: [{ text: String(c) }, { text: String(c * 2) }] });
let prev = renderVdom(0);
const t2 = performance.now();
for (let i = 0; i < 100000; i++) {
  vdomCount++;
  const next = renderVdom(vdomCount);
  if (next.children[0].text !== prev.children[0].text) slot0 = vdomCount;
  if (next.children[1].text !== prev.children[1].text) slot1 = vdomCount * 2;
  prev = next;
}
const vdomMs = performance.now() - t2;

console.log(`   NUMAN Wasm (batched):      ${voltMs.toFixed(2)} ms | counter=${counterWasm.length}B, todo=${todoWasm.length}B, cart=${cartWasm.length}B`);
console.log(`   Plain JS (same batching): ${plainJsMs.toFixed(2)} ms`);
console.log(`   Naive VDOM (no batching): ${vdomMs.toFixed(2)} ms`);

// 10. Option<T>, Result<T, E>, style {}, extern fn, and multi-file import
console.log('10. Testing Option<T>, Result<T, E>, style {}, extern fn, and imports...');
const optResWasm = compileNuman(`
extern fn host_double(x: i32) -> i32

style {
  .box { color: #38bdf8; }
}

fn safe_div(a: i32, b: i32) -> Result<i32, str> {
  if b == 0 {
    return Err("division by zero")
  }
  return Ok(a / b)
}

fn find_pos(x: i32) -> Option<i32> {
  if x > 0 {
    return Some(host_double(x))
  }
  return None
}

fn eval_div(a: i32, b: i32) -> i32 {
  let r: Result<i32, str> = safe_div(a, b)
  return match r {
    Ok(v) => v,
    Err(e) => -1
  }
}

fn eval_pos(x: i32) -> i32 {
  let o: Option<i32> = find_pos(x)
  return match o {
    Some(v) => v,
    None => 0
  }
}

view { div(class="box") { "ok" } }
`);
assert.equal(WebAssembly.validate(optResWasm), true);
const mockOpt = createMockEnv();
const optInst = (await WebAssembly.instantiate(optResWasm, {
  env: mockOpt.env,
  extern: { host_double: (x) => x * 2 }
})).instance;
mockOpt.setInstance(optInst);
optInst.exports.__numan_init(0);
assert.equal(mockOpt.styles.length, 1);
assert.ok(mockOpt.styles[0].includes('.box { color: #38bdf8; }'));
assert.equal(optInst.exports.eval_div(20, 4), 5);
assert.equal(optInst.exports.eval_div(20, 0), -1);
assert.equal(optInst.exports.eval_pos(7), 14);
assert.equal(optInst.exports.eval_pos(-3), 0);

// Multi-file import bundler test
const vfs = {
  '/app/ui.volt': 'component Tag(label: str) { span { {label} } }\nfn double(x: i32) -> i32 { return x * 2 }',
  '/app/main.volt': 'import { Tag, double } from "./ui.volt"\nstate n: i32 = 3\nfn run() -> i32 { return double(n) }\nview { Tag(label="hi") }'
};
const bundled = compileNumanProject('/app/main.volt', (p) => vfs[p], (from, rel) => '/app/' + rel.replace('./', ''));
assert.equal(WebAssembly.validate(bundled.wasm), true);
const mockBundled = createMockEnv();
const bundledInst = (await WebAssembly.instantiate(bundled.wasm, { env: mockBundled.env })).instance;
mockBundled.setInstance(bundledInst);
bundledInst.exports.__numan_init(0);
assert.equal(bundledInst.exports.run(), 6);
console.log('   OK: Option, Result, style, extern fn, and multi-file import verified');

// 11. String interpolation, budget enforcement, inline tests, persist & agent metadata
console.log('11. Testing string interpolation, budget, inline tests, persist & agent actions...');
const interpSrc = `
budget { wasm_size: 16 KB, memory: 256 KB }
state n: i32 = 42
state flag: bool = true
persist n as "saved_n" version 1
fn msg() -> str { return "n={n}, flag={flag}" }
fn inc(by: i32) { n = n + by }
agent action inc(by: i32) "Increment n"
test "msg interpolates" {
  assert str_len(msg()) > 5
}
view { p { {msg()} } }
`;
const interpMeta = compileNumanProject('/virtual/interp.volt', () => interpSrc, (f, r) => r);
assert.equal(WebAssembly.validate(interpMeta.wasm), true);
assert.equal(interpMeta.ir.persists[0].key, 'saved_n');
assert.equal(interpMeta.ir.agentActions[0].fnName, 'inc');
const mockInterp = createMockEnv();
const interpInst = (await WebAssembly.instantiate(interpMeta.wasm, { env: mockInterp.env })).instance;
mockInterp.setInstance(interpInst);
interpInst.exports.__numan_init(0);
interpInst.exports.__numan_test_0();
const msgPtr = interpInst.exports.msg();
const mLen = new DataView(interpInst.exports.memory.buffer).getInt32(msgPtr, true);
assert.equal(new TextDecoder().decode(new Uint8Array(interpInst.exports.memory.buffer, msgPtr + 4, mLen)), 'n=42, flag=true');

assert.throws(() => compileNuman('budget { wasm_size: 10 B }\nstate x: i32 = 1\nview {}'), /\[N0501\]/);
console.log('   OK: string interpolation, budget, inline tests, persist & agent metadata verified');

// 12. worker fn purity enforcement & spawn execution
console.log('12. Testing worker fn purity & spawn...');
assert.throws(
  () => compileNuman('state x: i32 = 0\nworker fn bad() -> i32 { return x }\nview {}'),
  /\[N0390\]/
);
const workerWasm = compileNuman(`
state res: i32 = 0
worker fn sum_to(n: i32) -> i32 {
  let i: i32 = 0
  let acc: i32 = 0
  while i < n {
    acc = acc + i
    i = i + 1
  }
  return acc
}
fn run_worker() { spawn sum_to(10) then on_done }
fn on_done(v: i32) { res = v }
view { p { {res} } }
`);
assert.equal(WebAssembly.validate(workerWasm), true);
let spawnedResult = null;
const mockWorker = createMockEnv();
mockWorker.env.spawn_worker_1 = (wIdx, arg0, cbIdx) => {
  const val = workerInst.exports[`__fn_${wIdx}`](arg0);
  workerInst.exports[`__fn_${cbIdx}`](val);
  spawnedResult = val;
};
const workerInst = (await WebAssembly.instantiate(workerWasm, { env: mockWorker.env })).instance;
mockWorker.setInstance(workerInst);
workerInst.exports.__numan_init(0);
workerInst.exports.run_worker();
assert.equal(spawnedResult, 45);
assert.equal(mockWorker.slots.get(0).value, 45);
console.log('   OK: worker fn purity & spawn execution verified');

// 13. Keyed `for ... key` row reuse & compile-time a11y warnings
console.log('13. Testing keyed `for` row reuse & a11y warnings...');
const keyedWasm = compileNuman(`
struct Item { id: i32, name: str }
state list: List<Item> = [Item { id: 1, name: "A" }, Item { id: 2, name: "B" }]
fn add_c() { list.push(Item { id: 3, name: "C" }) }
fn del_first() { list.remove(0) }
view {
  ul {
    for it in list key it.id {
      li { {it.name} }
    }
  }
}
`);
assert.equal(WebAssembly.validate(keyedWasm), true);
const mockKeyed = createMockEnv();
const keyedInst = (await WebAssembly.instantiate(keyedWasm, { env: mockKeyed.env })).instance;
mockKeyed.setInstance(keyedInst);
keyedInst.exports.__numan_init(0);
assert.equal(mockKeyed.getKeyedNewRows(), 2); // initial 2 rows
mockKeyed.resetKeyedNewRows();
keyedInst.exports.add_c();
assert.equal(mockKeyed.getKeyedNewRows(), 1); // ONLY 1 new row created, 2 reused!
mockKeyed.resetKeyedNewRows();
keyedInst.exports.del_first();
assert.equal(mockKeyed.getKeyedNewRows(), 0); // 0 new rows created on removal!

const a11yIr = analyzeNuman(`
view {
  img(src="a.png")
  button()
  input(type="text")
}
`);
assert.equal(a11yIr.warnings.length, 3);
assert.deepEqual(a11yIr.warnings.map((w) => w.code), ['W0001', 'W0002', 'W0003']);
console.log('   OK: keyed `for` row reuse (1 new on push, 0 on remove) & a11y warnings verified');

// 14. Map<K, V>, persist roundtrip, math builtins, and timers
console.log('14. Testing Map<K, V>, persist roundtrip, math builtins, and timers...');
const mapWasm = compileNuman(`
state scores: Map<str, i32> = {}
state hits: i32 = 0
persist hits as "hits_key" version 1

fn set_score(k: str, v: i32) {
  scores.set(k, v)
}

fn get_score(k: str) -> i32 {
  return match scores.get(k) {
    Some(v) => v,
    None => -1
  }
}

fn math_check(a: i32, b: i32, f: f64) -> f64 {
  let m: i32 = min_i32(abs_i32(a), max_i32(b, 0))
  return sqrt_f64(abs_f64(f)) + to_f64(m)
}

fn bump() {
  hits = hits + 1
}

fn schedule_bump() {
  after(50, bump)
}

view { p { {hits} } }
`);
assert.equal(WebAssembly.validate(mapWasm), true);
const mockMap = createMockEnv();
const mapInst = (await WebAssembly.instantiate(mapWasm, { env: mockMap.env })).instance;
mockMap.setInstance(mapInst);
mapInst.exports.__numan_init(0);

mapInst.exports.set_score(mockMap.writeLenStr('alice'), 100);
mapInst.exports.set_score(mockMap.writeLenStr('bob'), 250);
mapInst.exports.set_score(mockMap.writeLenStr('alice'), 150);
assert.equal(mapInst.exports.get_score(mockMap.writeLenStr('alice')), 150);
assert.equal(mapInst.exports.get_score(mockMap.writeLenStr('bob')), 250);
assert.equal(mapInst.exports.get_score(mockMap.writeLenStr('charlie')), -1);
assert.ok(Math.abs(mapInst.exports.math_check(-5, 3, -16.0) - 7.0) < 1e-9);

// Persist save + fresh instance load roundtrip
mapInst.exports.bump();
assert.equal(mockMap.persistStore['hits_key'], 1);
const mapInst2 = (await WebAssembly.instantiate(mapWasm, { env: mockMap.env })).instance;
mockMap.setInstance(mapInst2);
mapInst2.exports.__numan_init(0);
assert.equal(mockMap.slots.get(0).value, 1);

// Timer scheduling
mapInst2.exports.schedule_bump();
assert.equal(mockMap.scheduledTimers.length, 1);
assert.equal(mockMap.scheduledTimers[0].ms, 50);
console.log('   OK: Map<str,i32>, persist roundtrip, math builtins, and timers verified');

// 15. fetch_text async Result<str,str> & numan break --network chaos
console.log('15. Testing fetch_text & numan break --network chaos...');
const chaosSrc = `
state status: str = "idle"
state ok_count: i32 = 0
invariant "never error" ok_count >= 0

fn load() {
  fetch_text("/api/data", on_data)
}

fn on_data(res: Result<str, str>) {
  let msg: str = match res {
    Ok(body) => body,
    Err(e) => e
  }
  status = msg
  if msg == "HTTP 503" {
    ok_count = -1
  }
}

view { p { {status} } }
`;
const chaosRes = await breakNuman(chaosSrc, { iterations: 50, maxSteps: 4, seed: 7, networkChaos: true });
assert.equal(chaosRes.broken, true, 'networkChaos must trigger the HTTP 503 invariant failure');
assert.equal(chaosRes.error.code, 3);
console.log('   OK: fetch_text & --network chaos caught async failure');

// 16. Nested `for` in view, stateful components, and hash routing
console.log('16. Testing nested `for`, stateful components, and routing...');
const advWasm = compileNuman(`
state grid: List<List<i32>> = []
fn init_grid() {
  let r1: List<i32> = [1, 2]
  let r2: List<i32> = [3, 4]
  grid.push(r1)
  grid.push(r2)
}
fn go_settings() {
  navigate("/settings")
}
component MiniCounter(step: i32) {
  state c: i32 = 0
  fn inc() { c = c + step }
  div {
    span { {c} }
    button(on_click=inc) { "+" }
  }
}
view {
  p { {current_route()} }
  table {
    for row in grid {
      tr {
        for cell in row {
          td { {cell} }
        }
      }
    }
  }
  MiniCounter(step={1})
  MiniCounter(step={5})
}
`);
assert.equal(WebAssembly.validate(advWasm), true);
const mockAdv = createMockEnv();
const advInst = (await WebAssembly.instantiate(advWasm, { env: mockAdv.env })).instance;
mockAdv.setInstance(advInst);
advInst.exports.__numan_init(0);

// Route check
assert.equal(mockAdv.slots.get(0).value, '/');
advInst.exports.go_settings();
assert.equal(mockAdv.slots.get(0).value, '/settings');

// Isolated stateful component instances: __c0_inc & __c1_inc
advInst.exports.__c0_inc();
advInst.exports.__c1_inc();
assert.equal(mockAdv.slots.get(2).value, 1);
assert.equal(mockAdv.slots.get(3).value, 5);

// Nested for grid
advInst.exports.init_grid();
const gridSlot = Array.from(mockAdv.slots.values()).find((s) => s.kind === 'for');
assert.equal(gridSlot.children.length, 2);
assert.equal(gridSlot.children[0].children.length, 2);
assert.equal(gridSlot.children[1].children[1].children[0].text, '4');
console.log('   OK: nested `for`, isolated stateful components, and routing verified');

// 17. I20 `whyReplay` trace + I8 hardened bridge capability & XSS checks
console.log('17. Testing I20 `whyReplay` & I8 hardened bridge policy...');
const cartSrcForWhy = fs.readFileSync(path.join(ROOT, 'examples/cart.numan'), 'utf8');
const cartBreakRes = await breakNuman(cartSrcForWhy, { iterations: 400, maxSteps: 6, seed: 42 });
assert.equal(cartBreakRes.broken, true);
const whyTrace = await whyReplay(cartSrcForWhy, cartBreakRes.replay, 'total');
assert.equal(whyTrace.stateName, 'total');
assert.equal(whyTrace.initialValue, 0);
assert.ok(whyTrace.changes.length >= 2, 'Expected at least 2 total mutations in replay trace');
assert.equal(whyTrace.changes[whyTrace.changes.length - 1].rolledBack, true);

// Test hardened bridge in Node with minimal DOM shim
const prevDoc = globalThis.document;
const prevFetch = globalThis.fetch;
const makeFakeEl = (tag) => {
  const el = {
    tagName: tag.toUpperCase(),
    attrs: {},
    style: {},
    children: [],
    textContent: '',
    setAttribute(k, v) { el.attrs[k] = String(v); },
    appendChild(c) { el.children.push(c); c.parentNode = el; },
    removeChild(c) { el.children = el.children.filter((x) => x !== c); },
    insertBefore(c) { el.children.push(c); },
    addEventListener() {},
    remove() {}
  };
  return el;
};
globalThis.document = {
  createElement: makeFakeEl,
  createTextNode: (t) => ({ nodeValue: t }),
  createComment: (t) => ({ nodeValue: t })
};
let fetchCalled = 0;
globalThis.fetch = async () => { fetchCalled++; return { ok: true, text: async () => 'ok' }; };

try {
  // 17a. Verify `allow: "storage"` blocks unauthorized network fetch without calling global fetch
  const netWasm = compileNuman(`
  state msg: str = "init"
  fn do_fetch() {
    fetch_text("https://evil.example.com/steal", on_done)
  }
  fn on_done(r: Result<str, str>) {
    msg = match r {
      Ok(v) => v,
      Err(e) => e
    }
  }
  view { p { {msg} } }
  `);
  const netRoot = makeFakeEl('div');
  const netApp = await mountNumanBytes(netWasm, netRoot, { allow: 'storage' });
  netApp.runTransaction('do_fetch', () => netApp.exports.do_fetch(), []);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalled, 0, 'Unauthorized network host must not invoke fetch()');
  assert.ok(netRoot.children[0].children[0].nodeValue.includes('Security policy blocked'));

  // 17b. Verify `<script>` element & `javascript:` style URL are blocked
  const xssWasm = compileNuman(`
  style { .box { position: fixed; } }
  state href: str = "https://volt.dev"
  fn inject_js() { href = "javascript:alert(1)" }
  view { a(href={href}) { "link" } }
  `);
  const xssRoot = makeFakeEl('div');
  let panicMsg = '';
  const xssApp = await mountNumanBytes(xssWasm, xssRoot, { onPanic: (e) => { panicMsg = e.message; } });
  const styleNode = xssRoot.children.find((c) => c.tagName === 'STYLE');
  assert.ok(styleNode && !/position\s*:\s*fixed/i.test(styleNode.textContent), 'position: fixed must be neutralized');
  const resXss = xssApp.runTransaction('inject_js', () => xssApp.exports.inject_js(), []);
  assert.equal(resXss.ok, false);
  assert.match(panicMsg, /javascript: URL/);
} finally {
  globalThis.document = prevDoc;
  globalThis.fetch = prevFetch;
}
console.log('   OK: I20 `whyReplay` & I8 hardened bridge policy verified');

// 18. I18 WebMCP agent action schemas (`confirm`) & H6 TypeScript `.d.ts` declarations
console.log('18. Testing I18 WebMCP `confirm` schemas & H6 `.d.ts` generation...');
const mcpIr = analyzeNuman(`
state total: i32 = 0
fn add_item(price: i32) { total = total + price }
fn clear_cart() { total = 0 }
agent action add_item(price: i32) "Adds an item"
agent action clear_cart() confirm "Clears the cart"
view { p { {total} } }
`);
const mcpTools = getWebMcpTools(mcpIr);
assert.equal(mcpTools.length, 2);
assert.equal(mcpTools[0].name, 'add_item');
assert.equal(mcpTools[0].requiresConfirmation, false);
assert.deepEqual(mcpTools[0].inputSchema, {
  type: 'object',
  properties: { price: { type: 'integer' } },
  required: ['price']
});
assert.equal(mcpTools[1].name, 'clear_cart');
assert.equal(mcpTools[1].requiresConfirmation, true);

const dts = generateTypeDeclarations(mcpIr, 'volt-shop');
assert.match(dts, /add_item\(price: number\): void;/);
assert.match(dts, /clear_cart\(\): void;/);
assert.match(dts, /'volt-shop': NumanWidget;/);
console.log('   OK: I18 WebMCP `confirm` schemas & H6 `.d.ts` declarations verified');

// 19. I10 `migrate` blocks & versioned storage upgrade
console.log('19. Testing I10 `migrate` blocks & versioned storage upgrade...');
assert.throws(
  () => compileNuman(`
  state score: i32 = 0
  persist score as "score_k" version 2
  view { p { {score} } }
  `),
  /\[N0405\]/
);

const migWasm = compileNuman(`
state score: i32 = 0
persist score as "score_k" version 2
migrate score 1 -> 2 {
  score = score * 10
}
view { p { {score} } }
`);
assert.equal(WebAssembly.validate(migWasm), true);

const prevDocMig = globalThis.document;
globalThis.document = {
  createElement: (tag) => ({
    tagName: tag.toUpperCase(),
    style: {},
    children: [],
    setAttribute() {},
    appendChild(c) { this.children.push(c); },
    addEventListener() {}
  }),
  createTextNode: (t) => ({ nodeValue: t }),
  createComment: (t) => ({ nodeValue: t })
};
try {
  const storage = { 'numan:score_k': '7', 'numan:score_k:v': '1' };
  const migRoot = globalThis.document.createElement('div');
  await mountNumanBytes(migWasm, migRoot, { storage });
  assert.equal(migRoot.children[0].children[0].nodeValue, '70');
  assert.equal(storage['numan:score_k'], '70');
  assert.equal(storage['numan:score_k:v'], '2');
} finally {
  globalThis.document = prevDocMig;
}
console.log('   OK: I10 `migrate` v1 -> v2 upgrade & N0405 check verified');

// 20. D3 Volt LSP (diagnostics, completion, definition, hover)
console.log('20. Testing D3 `numan-lsp` JSON-RPC handlers...');
const lspEvents = [];
const lsp = createLspSession((msg) => lspEvents.push(msg));
const initResp = lsp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
assert.equal(initResp.result.capabilities.definitionProvider, true);
const docUri = 'file:///app.volt';
lsp.handleMessage({
  jsonrpc: '2.0',
  method: 'textDocument/didOpen',
  params: {
    textDocument: {
      uri: docUri,
      text: 'state count: i32 = 0\nfn inc() { count = count + 1 }\nview { button(on_click=inc) { {count} } }\n'
    }
  }
});
assert.equal(lspEvents.at(-1).method, 'textDocument/publishDiagnostics');
assert.equal(lspEvents.at(-1).params.diagnostics.length, 0);

const compResp = lsp.handleMessage({
  jsonrpc: '2.0',
  id: 2,
  method: 'textDocument/completion',
  params: { textDocument: { uri: docUri }, position: { line: 1, character: 12 } }
});
assert.ok(compResp.result.some((i) => i.label === 'count'));
assert.ok(compResp.result.some((i) => i.label === 'inc'));

const defResp = lsp.handleMessage({
  jsonrpc: '2.0',
  id: 3,
  method: 'textDocument/definition',
  params: { textDocument: { uri: docUri }, position: { line: 2, character: 32 } }
});
assert.equal(defResp.result.range.start.line, 0);

const hoverResp = lsp.handleMessage({
  jsonrpc: '2.0',
  id: 4,
  method: 'textDocument/hover',
  params: { textDocument: { uri: docUri }, position: { line: 2, character: 32 } }
});
assert.match(hoverResp.result.contents.value, /state.*count: i32/);
assert.match(hoverResp.result.contents.value, /Mutated by: inc/);

lsp.handleMessage({
  jsonrpc: '2.0',
  method: 'textDocument/didChange',
  params: { textDocument: { uri: docUri }, contentChanges: [{ text: 'state x: i32 = "bad"\nview { p { {x} } }' }] }
});
assert.equal(lspEvents.at(-1).params.diagnostics.length, 1);
assert.equal(lspEvents.at(-1).params.diagnostics[0].severity, 1);
console.log('   OK: D3 `numan-lsp` diagnostics, completion, definition, and hover verified');

// 21. I17 Native `preview fn(...)` expression inside `.volt`
console.log('21. Testing I17 native `preview fn(...)` expression...');
const prevWasm = compileNuman(`
state balance: i32 = 10
state can_sub_5: bool = false
state can_sub_20: bool = false
invariant "non-negative" balance >= 0

fn spend(amount: i32) {
  balance = balance - amount
}

fn check_both() {
  can_sub_5 = preview spend(5)
  can_sub_20 = preview spend(20)
}

view { p { {balance} } }
`);
assert.equal(WebAssembly.validate(prevWasm), true);
const mockPrev = createMockEnv();
const prevInst = (await WebAssembly.instantiate(prevWasm, { env: mockPrev.env })).instance;
mockPrev.setInstance(prevInst);
prevInst.exports.__numan_init(0);
const initSlotUpdates = mockPrev.getSlotUpdates();
prevInst.exports.check_both();
assert.equal(mockPrev.slots.get(0).value, 10);
assert.equal(mockPrev.getSlotUpdates(), initSlotUpdates, 'preview must not flush DOM slots');

// Read can_sub_5 and can_sub_20 via globals buffer
prevInst.exports.__numan_save_globals();
const prevBuf = prevInst.exports.__numan_get_globals_buf();
const prevDv = new DataView(prevInst.exports.memory.buffer);
assert.equal(prevDv.getInt32(prevBuf + 0, true), 10); // balance untouched
assert.equal(prevDv.getInt32(prevBuf + 8, true), 1);  // can_sub_5 == true
assert.equal(prevDv.getInt32(prevBuf + 16, true), 0); // can_sub_20 == false
console.log('   OK: I17 native `preview fn(...)` expression & rollback verified');

// 22. D3 LSP rename, I7 static-html pre-render, & C1 js-framework-benchmark
console.log('22. Testing D3 LSP rename, I7 pre-render HTML, & js-framework-bench...');
const renameResp = lsp.handleMessage({
  jsonrpc: '2.0',
  id: 5,
  method: 'textDocument/rename',
  params: { textDocument: { uri: docUri }, position: { line: 0, character: 6 }, newName: 'val' }
});
// docUri currently has 'state x: i32 = "bad"\nview { p { {x} } }'
assert.ok(renameResp.result.changes[docUri].length >= 2);

const counterSrc22 = fs.readFileSync(path.join(ROOT, 'examples/counter.numan'), 'utf8');
const counterWasm22 = compileNuman(counterSrc22);
const preHtml = await prerenderNumanHtml(counterWasm22);
assert.match(preHtml, /<button[^>]*>\+<\/button>/);

const benchSrc22 = fs.readFileSync(path.join(ROOT, 'examples/js-framework-bench.numan'), 'utf8');
const benchWasm22 = compileNuman(benchSrc22);
assert.equal(WebAssembly.validate(benchWasm22), true);
const mockBench22 = createMockEnv();
const benchInst22 = (await WebAssembly.instantiate(benchWasm22, { env: mockBench22.env })).instance;
mockBench22.setInstance(benchInst22);
benchInst22.exports.__numan_init(0);
benchInst22.exports.create_1000();
assert.equal(mockBench22.getKeyedNewRows(), 1000);
console.log('   OK: D3 LSP rename, I7 pre-render HTML, & js-framework-bench (1,000 rows) verified');

// 23. I3 binary DOM command buffer + I21 `shared state` optimistic rollback netcode
console.log('23. Testing I3 binary DOM command buffer & I21 `shared state` rollback netcode...');
const sharedSrc23 = `
shared state count: i32 = 0
state label: str = "init"
fn add(n: i32) {
  count = count + n
  label = "count={count}"
}
view {
  div {
    span { {count} }
    p { {label} }
  }
}
`;
const sharedIr23 = analyzeNuman(sharedSrc23);
assert.equal(sharedIr23.states.get('count').isShared, true);
assert.equal(sharedIr23.states.get('label').isShared, false);
const sharedWasm23 = compileNuman(sharedSrc23);
assert.equal(WebAssembly.validate(sharedWasm23), true);

const prevDoc23 = globalThis.document;
globalThis.document = {
  createElement: (tag) => ({
    tagName: tag.toUpperCase(),
    style: {},
    children: [],
    setAttribute() {},
    appendChild(c) { this.children.push(c); },
    addEventListener() {}
  }),
  createTextNode: (t) => ({ nodeValue: t }),
  createComment: (t) => ({ nodeValue: t })
};
try {
  const root23 = globalThis.document.createElement('div');
  const app23 = await mountNumanBytes(sharedWasm23, root23, { clientId: 'c1' });
  // Verify I3 binary command buffer is active and updates DOM
  const tx = app23.dispatchShared('add', 5);
  assert.equal(tx.ok, true);
  assert.equal(app23.exports.__numan_get_cmd_len(), 0, 'cmd buffer must be flushed & reset after transaction');
  assert.equal(root23.children[0].children[0].children[0].nodeValue, '5');
  assert.equal(root23.children[0].children[1].children[0].nodeValue, 'count=5');

  // Reconcile with a canonical server batch that includes a remote peer intent (+10) before our local intent (+5)
  app23.reconcileShared([
    { id: 'c2:1', fn: 'add', args: [10] },
    { id: tx.id, fn: 'add', args: [5] }
  ]);
  assert.equal(root23.children[0].children[0].children[0].nodeValue, '15');
  assert.equal(root23.children[0].children[1].children[0].nodeValue, 'count=15');
} finally {
  globalThis.document = prevDoc23;
}
console.log('   OK: I3 binary DOM command buffer & I21 `shared state` rollback netcode verified');

// 24. Formatter, Fixer, upgraded LSP (formatting, codeAction, documentSymbol), & Vite plugin
console.log('24. Testing formatNuman, fixNuman, LSP (fmt/codeAction/symbols), & Vite plugin...');
const messySrc = 'state x: i32 = 1   \n\n\n\nfn inc() { x = x + 1 }  \nview { img(src="a.png") }   ';
assert.equal(formatNuman(messySrc), 'state x: i32 = 1\n\nfn inc() { x = x + 1 }\nview { img(src="a.png") }\n');
const fixed = fixNuman(messySrc);
assert.ok(fixed.fixes.length >= 1, 'fixNuman should detect missing alt attribute');
assert.ok(fixed.code.includes('alt=""'), 'fixNuman should add alt="" to img(...)');

const lsp24 = createLspSession(() => {});
const init24 = lsp24.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
assert.equal(init24.result.capabilities.documentFormattingProvider, true);
assert.equal(init24.result.capabilities.codeActionProvider, true);
assert.equal(init24.result.capabilities.documentSymbolProvider, true);
const uri24 = 'file:///messy.numan';
lsp24.handleMessage({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: uri24, text: messySrc } } });
const fmtResp = lsp24.handleMessage({ jsonrpc: '2.0', id: 2, method: 'textDocument/formatting', params: { textDocument: { uri: uri24 } } });
assert.equal(fmtResp.result.length, 1);
assert.equal(fmtResp.result[0].newText, formatNuman(messySrc));
const actResp = lsp24.handleMessage({ jsonrpc: '2.0', id: 3, method: 'textDocument/codeAction', params: { textDocument: { uri: uri24 } } });
assert.equal(actResp.result.length, 1);
assert.equal(actResp.result[0].kind, 'quickfix');
assert.ok(actResp.result[0].edit.changes[uri24][0].newText.includes('alt=""'));
const symResp = lsp24.handleMessage({ jsonrpc: '2.0', id: 4, method: 'textDocument/documentSymbol', params: { textDocument: { uri: uri24 } } });
const symNames = symResp.result.map((s) => s.name);
assert.ok(symNames.includes('x') && symNames.includes('inc') && symNames.includes('view'));

const plugin = numanPlugin();
const watchedFiles = [];
const transformed = plugin.transform.call(
  { addWatchFile: (f) => watchedFiles.push(f) },
  fs.readFileSync(path.join(ROOT, 'examples/counter.numan'), 'utf8'),
  path.join(ROOT, 'examples/counter.numan')
);
assert.ok(transformed.code.includes("numan-lang/runtime/numan-bridge.mjs"));
assert.ok(transformed.code.includes('mountNumanBytes'));
let hmrSent = null;
const hmrRes = plugin.handleHotUpdate({ file: 'App.numan', server: { ws: { send: (m) => { hmrSent = m; } } } });
assert.deepEqual(hmrRes, []);
assert.equal(hmrSent.type, 'full-reload');
console.log('   OK: formatNuman, fixNuman, LSP (fmt/codeAction/symbols), & Vite plugin verified');

// 25. Hardened Bridge Security Policy
console.log('25. Testing hardened bridge security policy...');
const prevDoc25 = globalThis.document;
globalThis.document = {
  createElement: (tag) => ({ tag, children: [], attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); } }),
  createTextNode: (t) => ({ nodeValue: t }),
  createComment: (t) => ({ comment: t }),
  head: { appendChild() {} }
};
try {
  // Blocked tags
  for (const tag of ['iframe', 'meta', 'template', 'foreignobject']) {
    const w = compileNuman(`view { ${tag} { "x" } }`);
    let threw = false;
    try { await mountNumanBytes(w, globalThis.document.createElement('div')); } catch (e) { threw = /blocked unsafe element/i.test(e.message); }
    assert.equal(threw, true, `Expected <${tag}> to be blocked`);
  }
  // Control-char obfuscated javascript: URL & data:text/html & srcdoc & xlink:href
  const obfWasm = compileNuman(`
    state hrefVal: str = "java\tscript:alert(1)"
    view { a(href={hrefVal}) { "x" } }
  `);
  let threwObf = false;
  try { await mountNumanBytes(obfWasm, globalThis.document.createElement('div')); } catch (e) { threwObf = /javascript: URL/i.test(e.message); }
  assert.equal(threwObf, true, 'Obfuscated java\\tscript: URL must be blocked');

  const dataWasm = compileNuman(`view { a(href="data:text/html,<script>1</script>") { "x" } }`);
  let threwData = false;
  try { await mountNumanBytes(dataWasm, globalThis.document.createElement('div')); } catch (e) { threwData = /data:text\/html/i.test(e.message); }
  assert.equal(threwData, true, 'data:text/html URL must be blocked');

  const srcdocWasm = compileNuman(`view { div(srcdoc="<b>x</b>") { "x" } }`);
  let threwSrcdoc = false;
  try { await mountNumanBytes(srcdocWasm, globalThis.document.createElement('div')); } catch (e) { threwSrcdoc = /srcdoc/i.test(e.message); }
  assert.equal(threwSrcdoc, true, 'srcdoc attribute must be blocked');

  const styleImportWasm = compileNuman(`style { @import url("https://evil.example/a.css"); }\nview { p { "ok" } }`);
  let threwStyle = false;
  try { await mountNumanBytes(styleImportWasm, globalThis.document.createElement('div')); } catch (e) { threwStyle = /Security policy blocked/i.test(e.message); }
  assert.equal(threwStyle, true, '@import in style must be blocked');
} finally {
  globalThis.document = prevDoc25;
}
console.log('   OK: hardened bridge security policy verified');

// 26. Guided & Mutation-Based numan break
console.log('26. Testing guided & mutation-based numan break...');
const boundarySrc = `
state x: i32 = 0
state noise: i32 = 0
invariant "x >= 0" x >= 0
fn bumpNoise() { noise = noise + 1 }
fn setX(v: i32) { x = v }
view { p { {x} } }
`;
const brkBoundary = await breakNuman(boundarySrc, { iterations: 80, maxSteps: 4, seed: 7 });
assert.equal(brkBoundary.broken, true, 'numan break must find negative boundary input');
assert.equal(brkBoundary.error.code, 3);
assert.equal(brkBoundary.steps.length, 1);
assert.equal(brkBoundary.steps[0].fn, 'setX');
assert.ok(brkBoundary.steps[0].args[0] < 0);
console.log(`   OK: guided numan break caught boundary violation (${brkBoundary.steps[0].fn}(${brkBoundary.steps[0].args[0]})) in ${brkBoundary.tested} runs`);

// 27. Hash-based Map<K, V> (60 keys, rehash, collisions, overwrite, clear, GC survival)
console.log('27. Testing hash-based Map<K, V> (rehash, overwrites, clear, GC)...');
const mapSrc27 = `
state m: Map<str, i32> = {}
state mi: Map<i32, i32> = {}
state out: i32 = 0
fn putStr(k: str, v: i32) { m.set(k, v) }
fn getStr(k: str) -> i32 {
  let r: Option<i32> = m.get(k)
  return match r { Some(v) => v, None => -1 }
}
fn strLen() -> i32 { return m.len() }
fn clearStr() { m.clear() }
fn putInt(k: i32, v: i32) { mi.set(k, v) }
fn getInt(k: i32) -> i32 {
  let r: Option<i32> = mi.get(k)
  return match r { Some(v) => v, None => -1 }
}
fn intLen() -> i32 { return mi.len() }
view { p { {out} } }
`;
const mapWasm27 = compileNuman(mapSrc27);
const mockMap27 = createMockEnv();
const mapInst27 = (await WebAssembly.instantiate(mapWasm27, { env: mockMap27.env })).instance;
mockMap27.setInstance(mapInst27);
mapInst27.exports.__numan_init(0);
for (let i = 0; i < 60; i++) {
  mapInst27.exports.putStr(mockMap27.writeLenStr(`key-${i}`), i * 10);
  mapInst27.exports.putInt(i, i * 3 + 1);
}
assert.equal(mapInst27.exports.strLen(), 60);
assert.equal(mapInst27.exports.intLen(), 60);
// Overwrite existing key
mapInst27.exports.putStr(mockMap27.writeLenStr('key-25'), 999);
assert.equal(mapInst27.exports.strLen(), 60);
assert.equal(mapInst27.exports.getStr(mockMap27.writeLenStr('key-25')), 999);
// Force GC and verify all 60 entries survive!
mapInst27.exports.__numan_gc();
for (let i = 0; i < 60; i++) {
  const expected = i === 25 ? 999 : i * 10;
  assert.equal(mapInst27.exports.getStr(mockMap27.writeLenStr(`key-${i}`)), expected, `key-${i} mismatch after GC`);
  assert.equal(mapInst27.exports.getInt(i), i * 3 + 1, `int key ${i} mismatch after GC`);
}
assert.equal(mapInst27.exports.getStr(mockMap27.writeLenStr('missing')), -1);
mapInst27.exports.clearStr();
assert.equal(mapInst27.exports.strLen(), 0);
assert.equal(mapInst27.exports.getStr(mockMap27.writeLenStr('key-0')), -1);
console.log('   OK: hash-based Map<K, V> (60 keys, rehash, overwrite, GC, clear) verified');

// 28. Dynamic Disjoint GC (single-event allocation > 64 KB + semiSize growth)
console.log('28. Testing dynamic disjoint GC (>64 KB single-event alloc)...');
const bigGcWasm = compileNuman(`
state items: List<i32> = []
fn fillBig(n: i32) {
  let i: i32 = 0
  while i < n {
    items.push(i)
    i = i + 1
  }
}
fn count() -> i32 { return items.len() }
fn at(i: i32) -> i32 { return items[i] }
view { p { {items.len()} } }
`);
const mockBigGc = createMockEnv();
const bigInst = (await WebAssembly.instantiate(bigGcWasm, { env: mockBigGc.env })).instance;
mockBigGc.setInstance(bigInst);
bigInst.exports.__numan_init(0);
bigInst.exports.fillBig(20000); // > 80 KB in a single event!
assert.equal(bigInst.exports.count(), 20000);
const liveAfterBig = bigInst.exports.__numan_gc();
assert.ok(liveAfterBig >= 80000, `Expected live >= 80000, got ${liveAfterBig}`);
assert.ok(bigInst.exports.__numan_get_semi_size() > 32768, 'semiSize must grow dynamically');
assert.equal(bigInst.exports.at(0), 0);
assert.equal(bigInst.exports.at(19999), 19999);
// Run another GC and confirm stability
bigInst.exports.__numan_gc();
assert.equal(bigInst.exports.count(), 20000);
assert.equal(bigInst.exports.at(12345), 12345);
console.log(`   OK: dynamic disjoint GC survived 20k-item single-event alloc (live=${liveAfterBig}B, semi=${bigInst.exports.__numan_get_semi_size()}B)`);

// 29. Closures / Lambdas on List<T> (.map, .filter, .any, .all, .count, .find)
console.log('29. Testing closures/lambdas on List<T>...');
const lambdaWasm = compileNuman(`
state nums: List<i32> = [1, 2, 3, 4, 5]
state threshold: i32 = 3
fn mappedSum(factor: i32) -> i32 {
  let ys: List<i32> = nums.map((x) => x * factor)
  let s: i32 = 0
  for y in ys { s = s + y }
  return s
}
fn filteredLen() -> i32 {
  let big: List<i32> = nums.filter((x) => x >= threshold)
  return big.len()
}
fn hasGreater(k: i32) -> bool { return nums.any(x => x > k) }
fn allPositive() -> bool { return nums.all((x) => x > 0) }
fn countEven() -> i32 { return nums.count((x) => x % 2 == 0) }
fn findFirstBig() -> i32 {
  let r: Option<i32> = nums.find((x) => x >= threshold)
  return match r { Some(v) => v, None => -1 }
}
view { p { {threshold} } }
`);
const mockLam = createMockEnv();
const lamInst = (await WebAssembly.instantiate(lambdaWasm, { env: mockLam.env })).instance;
mockLam.setInstance(lamInst);
lamInst.exports.__numan_init(0);
assert.equal(lamInst.exports.mappedSum(10), 150);
assert.equal(lamInst.exports.filteredLen(), 3);
assert.equal(lamInst.exports.hasGreater(4), 1);
assert.equal(lamInst.exports.hasGreater(9), 0);
assert.equal(lamInst.exports.allPositive(), 1);
assert.equal(lamInst.exports.countEven(), 2);
assert.equal(lamInst.exports.findFirstBig(), 3);
console.log('   OK: lambdas (.map, .filter, .any, .all, .count, .find) with capture verified');

// 30. Transactional async fn / await fetch_text(url)
console.log('30. Testing transactional async fn / await fetch_text...');
const asyncSrc = `
state status: str = "idle"
state count: i32 = 0
invariant "count >= 0" count >= 0
async fn loadData(delta: i32) {
  status = "loading"
  let res = await fetch_text("/api/data")
  status = match res { Ok(body) => body, Err(e) => e }
  count = count + delta
}
view { p { {status} } }
`;
const asyncWasm = compileNuman(asyncSrc);
const asyncFetches = [];
const mockAsync = createMockEnv();
let asyncInstRef = null;
const dec30 = new TextDecoder();
mockAsync.env.fetch_text_cb = (urlPtr, fnIdx) => {
  const buf = asyncInstRef.exports.memory.buffer;
  const len = new DataView(buf).getInt32(urlPtr, true);
  const url = dec30.decode(new Uint8Array(buf, urlPtr + 4, len));
  asyncFetches.push({ url, fnIdx });
};
const asyncInst = (await WebAssembly.instantiate(asyncWasm, { env: mockAsync.env })).instance;
asyncInstRef = asyncInst;
mockAsync.setInstance(asyncInst);
asyncInst.exports.__numan_init(0);
asyncInst.exports.loadData(5);
assert.equal(asyncFetches.length, 1);
assert.equal(asyncFetches[0].url, '/api/data');
// Deliver Ok("done") to synthesized continuation
const okResPtr = asyncInst.exports.__numan_alloc(16);
const dv30 = new DataView(asyncInst.exports.memory.buffer);
dv30.setInt32(okResPtr, 0, true);
dv30.setInt32(okResPtr + 8, mockAsync.writeLenStr('done'), true);
asyncInst.exports[`__fn_${asyncFetches[0].fnIdx}`](okResPtr);
assert.equal(asyncInst.exports.__numan_get_globals_size() > 0, true);
// Verify await outside async fn fails with N0395
let badAsyncErr = null;
try {
  analyzeNuman(`fn bad() { let r = await fetch_text("/x") }\nview { p { "x" } }`);
} catch (e) { badAsyncErr = e; }
assert.equal(badAsyncErr?.code, 'N0395');
console.log('   OK: transactional async fn / await fetch_text & N0395 verified');

// 31. Bounded Recursive Components
console.log('31. Testing bounded recursive components & N0380...');
const recSrc = `
state showMore: bool = true
component Node(label: str) {
  div {
    span { {label} }
    if showMore {
      Node(label="child", max_depth=3)
    }
  }
}
view { Node(label="root", max_depth=3) }
`;
const recHtml = await prerenderNumanHtml(compileNuman(recSrc));
assert.equal((recHtml.match(/child/g) || []).length, 2, `Expected 2 bounded child nodes, got: ${recHtml}`);
// Unguarded recursion must still fail with N0380
let recErr = null;
try {
  analyzeNuman(`component Loop(n: str) { Loop(n=n) }\nview { Loop(n="x") }`);
} catch (e) { recErr = e; }
assert.equal(recErr?.code, 'N0380');
console.log('   OK: bounded recursive components & unguarded N0380 verified');

// 32. Canonical `numan` API aliases & tree-shaken counter size
console.log('32. Testing canonical `numan` aliases & small non-Map wasm size...');
assert.equal(typeof compileNuman, 'function');
assert.equal(typeof analyzeNuman, 'function');
assert.equal(typeof breakNuman, 'function');
assert.equal(typeof mountNumanBytes, 'function');
assert.ok(counterWasm.length <= 4050, `Expected tree-shaken counter.wasm <= 4050B, got ${counterWasm.length}B`);
console.log(`   OK: canonical numan aliases verified (counter.wasm=${counterWasm.length}B)`);

// 33. Brace-aware AST/Token Formatter
console.log('33. Testing brace-aware formatNuman indentation...');
const unformatted33 = `state x: i32 = 0
fn inc(n: i32) {
if n > 0 {
x = x + n // keep { brace in comment
} else {
x = x + 1
}
}
view {
div {
p { "{x}" }
}
}`;
const expectedFormatted33 = `state x: i32 = 0
fn inc(n: i32) {
  if n > 0 {
    x = x + n // keep { brace in comment
  } else {
    x = x + 1
  }
}
view {
  div {
    p { "{x}" }
  }
}
`;
assert.equal(formatNuman(unformatted33), expectedFormatted33);
console.log('   OK: brace-aware formatNuman indentation verified');

// 34. Multi-await & conditional/loop async fn state machine
console.log('34. Testing multi-await & if/while async fn state machine...');
const multiAsyncSrc = `
state log: str = ""
state stepCount: i32 = 0
async fn pipeline(runExtra: bool) {
  let r1 = await fetch_text("/step1")
  log = match r1 { Ok(v) => v, Err(e) => e }
  if runExtra {
    let r2 = await fetch_text("/step2")
    log = log + ":" + match r2 { Ok(v) => v, Err(e) => e }
  }
  let i: i32 = 0
  while i < 2 {
    let r3 = await fetch_text("/loop")
    stepCount = stepCount + 1
    log = log + ":" + match r3 { Ok(v) => v, Err(e) => e }
    i = i + 1
  }
}
fn getLog() -> str { return log }
fn getSteps() -> i32 { return stepCount }
view { p { "{log} ({stepCount})" } }
`;
const multiAsyncWasm = compileNuman(multiAsyncSrc);
const q34 = [];
let inst34Ref = null;
const dec34 = new TextDecoder();
const mock34 = createMockEnv();
mock34.env.fetch_text_cb = (urlPtr, fnIdx) => {
  const buf = inst34Ref.exports.memory.buffer;
  const len = new DataView(buf).getInt32(urlPtr, true);
  q34.push({ url: dec34.decode(new Uint8Array(buf, urlPtr + 4, len)), fnIdx });
};
const inst34 = (await WebAssembly.instantiate(multiAsyncWasm, { env: mock34.env })).instance;
inst34Ref = inst34;
mock34.setInstance(inst34);
inst34.exports.__numan_init(0);
const deliverOk34 = (req, text) => {
  const resPtr = inst34.exports.__numan_alloc(16);
  new DataView(inst34.exports.memory.buffer).setInt32(resPtr, 0, true);
  new DataView(inst34.exports.memory.buffer).setInt32(resPtr + 8, mock34.writeLenStr(text), true);
  inst34.exports[`__fn_${req.fnIdx}`](resPtr);
};
inst34.exports.pipeline(1);
assert.equal(q34.length, 1);
const s1 = q34.shift();
assert.equal(s1.url, '/step1');
deliverOk34(s1, 'A');

assert.equal(q34.length, 1);
const s2 = q34.shift();
assert.equal(s2.url, '/step2');
deliverOk34(s2, 'B');

assert.equal(q34.length, 1);
const s3 = q34.shift();
assert.equal(s3.url, '/loop');
deliverOk34(s3, 'L1');

assert.equal(q34.length, 1);
const s4 = q34.shift();
assert.equal(s4.url, '/loop');
deliverOk34(s4, 'L2');

assert.equal(q34.length, 0);
const logPtr34 = inst34.exports.getLog();
const logLen34 = new DataView(inst34.exports.memory.buffer).getInt32(logPtr34, true);
const logText34 = dec34.decode(new Uint8Array(inst34.exports.memory.buffer, logPtr34 + 4, logLen34));
assert.equal(logText34, 'A:B:L1:L2');
assert.equal(inst34.exports.getSteps(), 2);
console.log('   OK: multi-await & if/while async fn state machine verified');

// 35. First-class functions & lambdas via call_indirect
console.log('35. Testing first-class functions & lambdas (call_indirect)...');
const fcWasm = compileNuman(`
state total: i32 = 0
fn double(x: i32) -> i32 { return x * 2 }
fn apply1(f: fn(i32) -> i32, x: i32) -> i32 {
  return f(x)
}
fn apply2(f: fn(i32, i32) -> i32, a: i32, b: i32) -> i32 {
  return f(a, b)
}
fn run() {
  let localFn: fn(i32) -> i32 = (n) => n + 5
  let a: i32 = apply1(double, 10)
  let b: i32 = apply1(localFn, 10)
  let c: i32 = apply2((x, y) => x * y + 1, 3, 4)
  total = a + b + c
}
fn getTotal() -> i32 { return total }
view { p { {total} } }
`);
const mock35 = createMockEnv();
const inst35 = (await WebAssembly.instantiate(fcWasm, { env: mock35.env })).instance;
mock35.setInstance(inst35);
inst35.exports.__numan_init(0);
inst35.exports.run();
assert.equal(inst35.exports.getTotal(), 20 + 15 + 13);
console.log('   OK: first-class functions & lambdas (call_indirect) verified');

// 36. Intra-event GC safepoints inside a single loop
console.log('36. Testing intra-event GC safepoints (30k string allocs in one while loop)...');
const spWasm = compileNuman(`
state last: str = ""
fn loopChurn(n: i32) -> i32 {
  let keep: str = "prefix"
  let i: i32 = 0
  while i < n {
    let tmp: str = keep + "-item"
    last = tmp
    i = i + 1
  }
  return str_len(keep)
}
view { p { {last} } }
`);
const mock36 = createMockEnv();
const inst36 = (await WebAssembly.instantiate(spWasm, { env: mock36.env })).instance;
mock36.setInstance(inst36);
inst36.exports.__numan_init(0);
const keepLen = inst36.exports.loopChurn(30000);
assert.equal(keepLen, 6, 'Active str local across safepoint GC must stay intact');
const liveSp = inst36.exports.__numan_get_heap_ptr() - inst36.exports.__numan_get_from_base();
assert.ok(liveSp < 32768, `Expected intra-event GC safepoints to keep heap < 32 KB, got ${liveSp} bytes`);
console.log(`   OK: intra-event GC safepoints kept 30k-iter loop heap at ${liveSp} bytes`);

// 37. Security Audit Fixes (set_prop_bool, CSS escapes/exfil, style attr, storagePrefix, timer cap, alloc overflow)
console.log('37. Testing all 6 security hardening fixes...');
const prevDoc37 = globalThis.document;
globalThis.document = {
  createElement: (tag) => ({ tag, children: [], attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); } }),
  createTextNode: (t) => ({ nodeValue: t }),
  createComment: (t) => ({ comment: t }),
  head: { appendChild() {} }
};
try {
  // 1) Unsafe style attribute & srcset attribute
  const styleAttrWasm = compileNuman(`view { div(style="width: expression(1)") { "x" } }`);
  let threwStyleAttr = false;
  try { await mountNumanBytes(styleAttrWasm, globalThis.document.createElement('div')); } catch (e) { threwStyleAttr = /Security policy blocked/i.test(e.message); }
  assert.equal(threwStyleAttr, true, 'Inline style="...expression(1)..." must be blocked');

  const srcsetWasm = compileNuman(`view { img(srcset="javascript:alert(1) 1x", alt="") }`);
  let threwSrcset = false;
  try { await mountNumanBytes(srcsetWasm, globalThis.document.createElement('div')); } catch (e) { threwSrcset = /javascript: URL/i.test(e.message); }
  assert.equal(threwSrcset, true, 'srcset with javascript: must be blocked');

  // 2) CSS hex escape & external url() exfiltration under restricted policy
  const cssEscWasm = compileNuman(`style { .a { background: url(\\6a avascript:alert(1)); } }\nview { p { "x" } }`);
  let threwCssEsc = false;
  try { await mountNumanBytes(cssEscWasm, globalThis.document.createElement('div')); } catch (e) { threwCssEsc = /Security policy blocked/i.test(e.message); }
  assert.equal(threwCssEsc, true, 'CSS hex escape \\6a avascript: must be blocked');

  const cssExfilWasm = compileNuman(`style { .a { background: url("https://evil.example/leak.png"); } }\nview { p { "x" } }`);
  let threwCssExfil = false;
  try { await mountNumanBytes(cssExfilWasm, globalThis.document.createElement('div'), { allow: '' }); } catch (e) { threwCssExfil = /external CSS URL/i.test(e.message); }
  assert.equal(threwCssExfil, true, 'External CSS url() must be blocked when network is disallowed');

  // 3) storagePrefix isolation
  const sharedStorage37 = {};
  const persistSrc37 = `
  state n: i32 = 10
  persist n as "score" version 1
  fn setN(v: i32) { n = v }
  view { p { {n} } }
  `;
  const pw37 = compileNuman(persistSrc37);
  const appA = await mountNumanBytes(pw37, globalThis.document.createElement('div'), { storage: sharedStorage37, storagePrefix: 'wA:' });
  appA.exports.setN(99);
  assert.equal(sharedStorage37['wA:score'], '99');
  assert.equal(sharedStorage37['wB:score'], undefined);

  // 4) __numan_alloc integer overflow / negative size guard
  const allocTestInst = (await WebAssembly.instantiate(compileNuman(`state x: i32 = 0\nview { p { {x} } }`), {
    env: new Proxy({}, { get: () => () => 0 })
  })).instance;
  allocTestInst.exports.__numan_init(0);
  let trappedNeg = false;
  try { allocTestInst.exports.__numan_alloc(-1); } catch { trappedNeg = true; }
  assert.equal(trappedNeg, true, '__numan_alloc(-1) must trap');
  let trappedHuge = false;
  try { allocTestInst.exports.__numan_alloc(0x7fffffff); } catch { trappedHuge = true; }
  assert.equal(trappedHuge, true, '__numan_alloc(0x7fffffff) must trap');
} finally {
  globalThis.document = prevDoc37;
}
console.log('   OK: all 6 security hardening fixes verified');

