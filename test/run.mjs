import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { compileVolt, compileVoltProject, analyzeVolt, getWebMcpTools, generateTypeDeclarations } from '../src/compiler.mjs';
import { breakVolt, replayVolt, whyReplay, prerenderVoltHtml } from '../src/breaker.mjs';
import { mountVoltBytes } from '../runtime/volt-bridge.mjs';
import { createLspSession } from '../bin/volt-lsp.mjs';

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
    const ptr = exports.__volt_alloc(4 + bytes.length);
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
    const gBuf = exports.__volt_get_globals_buf();
    const gSz = exports.__volt_get_globals_size();
    exports.__volt_save_globals();
    const fromBase = exports.__volt_get_from_base();
    const heapPtr = exports.__volt_get_heap_ptr();
    const used = Math.max(0, heapPtr - fromBase);
    return {
      fromBase,
      heapPtr,
      globals: new Uint8Array(memory.buffer, gBuf, gSz).slice(),
      heap: used > 0 ? new Uint8Array(memory.buffer, fromBase, used).slice() : new Uint8Array(0)
    };
  };
  const restoreSnapshot = (snap) => {
    const gBuf = exports.__volt_get_globals_buf();
    new Uint8Array(memory.buffer, gBuf, snap.globals.length).set(snap.globals);
    if (snap.heap.length > 0) new Uint8Array(memory.buffer, snap.fromBase, snap.heap.length).set(snap.heap);
    exports.__volt_set_from_base(snap.fromBase);
    exports.__volt_set_heap_ptr(snap.heapPtr);
    exports.__volt_restore_globals();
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
    volt_panic(code, line, a, b) {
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
console.log('1. Testing examples/counter.volt...');
const counterWasm = compileVolt(fs.readFileSync(path.join(ROOT, 'examples/counter.volt'), 'utf8'));
assert.equal(WebAssembly.validate(counterWasm), true);
const mockCounter = createMockEnv();
const counterInst = (await WebAssembly.instantiate(counterWasm, { env: mockCounter.env })).instance;
mockCounter.setInstance(counterInst);
counterInst.exports.__volt_init(0);
assert.equal(counterInst.exports.clamp_zero(-10), 0);
assert.equal(counterInst.exports.clamp_zero(7), 7);
mockCounter.resetSlotUpdates();
counterInst.exports.inc();
assert.equal(mockCounter.slots.get(0).value, 1);
assert.equal(mockCounter.slots.get(1).value, 2);
assert.equal(mockCounter.getSlotUpdates(), 3);
console.log(`   OK: counter.wasm (${counterWasm.length} bytes)`);

// 2. Todo v0.4 (enum/match, remaining(), transitive reactivity D9, history, invariants, free-list D4)
console.log('2. Testing examples/todo.volt (enum/match, remaining(), Undo/Redo, free-list)...');
const todoWasm = compileVolt(fs.readFileSync(path.join(ROOT, 'examples/todo.volt'), 'utf8'));
assert.equal(WebAssembly.validate(todoWasm), true);
const mockTodo = createMockEnv();
const todoInst = (await WebAssembly.instantiate(todoWasm, { env: mockTodo.env })).instance;
mockTodo.setInstance(todoInst);
todoInst.exports.__volt_init(0);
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
console.log('3. Testing examples/cart.volt (invariant + transactional rollback, 10k stress)...');
const cartSrc = fs.readFileSync(path.join(ROOT, 'examples/cart.volt'), 'utf8');
const cartWasm = compileVolt(cartSrc);
assert.equal(WebAssembly.validate(cartWasm), true);
const mockCart = createMockEnv();
const cartInst = (await WebAssembly.instantiate(cartWasm, { env: mockCart.env })).instance;
mockCart.setInstance(cartInst);
cartInst.exports.__volt_init(0);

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
const safetyWasm = compileVolt(`
state xs: List<i32> = [10, 20]
fn bad_div(b: i32) -> i32 { return 10 / b }
fn bad_idx(i: i32) -> i32 { return xs[i] }
view {}
`);
const mockSafety = createMockEnv();
const safetyInst = (await WebAssembly.instantiate(safetyWasm, { env: mockSafety.env })).instance;
mockSafety.setInstance(safetyInst);
safetyInst.exports.__volt_init(0);
assert.equal(safetyInst.exports.bad_div(2), 5);
assert.throws(() => safetyInst.exports.bad_div(0));
assert.equal(mockSafety.getLastPanic().code, 2);
assert.equal(safetyInst.exports.bad_idx(1), 20);
assert.throws(() => safetyInst.exports.bad_idx(5));
assert.equal(mockSafety.getLastPanic().code, 1);
console.log('   OK: bounds & div0 traps verified with panic codes');

// 5. Between-event two-semispace copying GC (I2) — 50,000 string allocations
console.log('5. Testing between-event copying GC (50k string allocations)...');
const gcWasm = compileVolt(`
state s: str = "init"
fn churn(n: str) { s = n + "!" }
view { p { {s} } }
`);
const mockGc = createMockEnv();
const gcInst = (await WebAssembly.instantiate(gcWasm, { env: mockGc.env })).instance;
mockGc.setInstance(gcInst);
gcInst.exports.__volt_init(0);
let maxLiveAfterGc = 0;
for (let i = 0; i < 50000; i++) {
  const ptr = mockGc.writeLenStr(`msg-${i}`);
  gcInst.exports.churn(ptr);
  const used = gcInst.exports.__volt_get_heap_ptr() - gcInst.exports.__volt_get_from_base();
  if (used >= 16384) {
    const live = gcInst.exports.__volt_gc();
    if (live > maxLiveAfterGc) maxLiveAfterGc = live;
  }
}
assert.ok(maxLiveAfterGc < 256, `Expected live heap < 256 bytes after GC, got ${maxLiveAfterGc}`);
console.log(`   OK: 50k string churn stayed flat (max live after GC = ${maxLiveAfterGc} bytes)`);

// 6. volt break + volt replay (I15 + I6)
console.log('6. Testing volt break & volt replay on examples/cart.volt...');
const brk = await breakVolt(cartSrc, { iterations: 400, maxSteps: 10, seed: 42 });
assert.equal(brk.broken, true, 'volt break must discover the cart invariant violation');
assert.equal(brk.error.code, 3);
assert.ok(brk.steps.length <= 4, `Expected shrunk sequence <= 4 steps, got ${brk.steps.length}`);
const rep = await replayVolt(cartSrc, brk.replay);
assert.equal(rep.failed, true);
assert.equal(rep.error.code, 3);
console.log(`   OK: found & shrank to ${brk.steps.length} steps, replay reproduced failure`);

// 7. Static type checker + non-exhaustive match + error codes
console.log('7. Testing static type checker, V0xxx codes, and exhaustive match...');
assert.throws(() => compileVolt('state x: i32 = true\nview {}'), /\[V0305\]/);
assert.throws(() => compileVolt('state x: i32 = 0\nfn f() { x = true }\nview {}'), /\^/);
assert.throws(() => compileVolt('enum E { A, B }\nstate e: E = E.A\nfn f() -> i32 { return match e { E.A => 1 } }\nview {}'), /\[V0315\]/);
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
  const w = compileVolt(prog);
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

console.log(`   Volt Wasm (batched):      ${voltMs.toFixed(2)} ms | counter=${counterWasm.length}B, todo=${todoWasm.length}B, cart=${cartWasm.length}B`);
console.log(`   Plain JS (same batching): ${plainJsMs.toFixed(2)} ms`);
console.log(`   Naive VDOM (no batching): ${vdomMs.toFixed(2)} ms`);

// 10. Option<T>, Result<T, E>, style {}, extern fn, and multi-file import
console.log('10. Testing Option<T>, Result<T, E>, style {}, extern fn, and imports...');
const optResWasm = compileVolt(`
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
optInst.exports.__volt_init(0);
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
const bundled = compileVoltProject('/app/main.volt', (p) => vfs[p], (from, rel) => '/app/' + rel.replace('./', ''));
assert.equal(WebAssembly.validate(bundled.wasm), true);
const mockBundled = createMockEnv();
const bundledInst = (await WebAssembly.instantiate(bundled.wasm, { env: mockBundled.env })).instance;
mockBundled.setInstance(bundledInst);
bundledInst.exports.__volt_init(0);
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
const interpMeta = compileVoltProject('/virtual/interp.volt', () => interpSrc, (f, r) => r);
assert.equal(WebAssembly.validate(interpMeta.wasm), true);
assert.equal(interpMeta.ir.persists[0].key, 'saved_n');
assert.equal(interpMeta.ir.agentActions[0].fnName, 'inc');
const mockInterp = createMockEnv();
const interpInst = (await WebAssembly.instantiate(interpMeta.wasm, { env: mockInterp.env })).instance;
mockInterp.setInstance(interpInst);
interpInst.exports.__volt_init(0);
interpInst.exports.__volt_test_0();
const msgPtr = interpInst.exports.msg();
const mLen = new DataView(interpInst.exports.memory.buffer).getInt32(msgPtr, true);
assert.equal(new TextDecoder().decode(new Uint8Array(interpInst.exports.memory.buffer, msgPtr + 4, mLen)), 'n=42, flag=true');

assert.throws(() => compileVolt('budget { wasm_size: 10 B }\nstate x: i32 = 1\nview {}'), /\[V0501\]/);
console.log('   OK: string interpolation, budget, inline tests, persist & agent metadata verified');

// 12. worker fn purity enforcement & spawn execution
console.log('12. Testing worker fn purity & spawn...');
assert.throws(
  () => compileVolt('state x: i32 = 0\nworker fn bad() -> i32 { return x }\nview {}'),
  /\[V0390\]/
);
const workerWasm = compileVolt(`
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
workerInst.exports.__volt_init(0);
workerInst.exports.run_worker();
assert.equal(spawnedResult, 45);
assert.equal(mockWorker.slots.get(0).value, 45);
console.log('   OK: worker fn purity & spawn execution verified');

// 13. Keyed `for ... key` row reuse & compile-time a11y warnings
console.log('13. Testing keyed `for` row reuse & a11y warnings...');
const keyedWasm = compileVolt(`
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
keyedInst.exports.__volt_init(0);
assert.equal(mockKeyed.getKeyedNewRows(), 2); // initial 2 rows
mockKeyed.resetKeyedNewRows();
keyedInst.exports.add_c();
assert.equal(mockKeyed.getKeyedNewRows(), 1); // ONLY 1 new row created, 2 reused!
mockKeyed.resetKeyedNewRows();
keyedInst.exports.del_first();
assert.equal(mockKeyed.getKeyedNewRows(), 0); // 0 new rows created on removal!

const a11yIr = analyzeVolt(`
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
const mapWasm = compileVolt(`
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
mapInst.exports.__volt_init(0);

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
mapInst2.exports.__volt_init(0);
assert.equal(mockMap.slots.get(0).value, 1);

// Timer scheduling
mapInst2.exports.schedule_bump();
assert.equal(mockMap.scheduledTimers.length, 1);
assert.equal(mockMap.scheduledTimers[0].ms, 50);
console.log('   OK: Map<str,i32>, persist roundtrip, math builtins, and timers verified');

// 15. fetch_text async Result<str,str> & volt break --network chaos
console.log('15. Testing fetch_text & volt break --network chaos...');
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
const chaosRes = await breakVolt(chaosSrc, { iterations: 50, maxSteps: 4, seed: 7, networkChaos: true });
assert.equal(chaosRes.broken, true, 'networkChaos must trigger the HTTP 503 invariant failure');
assert.equal(chaosRes.error.code, 3);
console.log('   OK: fetch_text & --network chaos caught async failure');

// 16. Nested `for` in view, stateful components, and hash routing
console.log('16. Testing nested `for`, stateful components, and routing...');
const advWasm = compileVolt(`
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
advInst.exports.__volt_init(0);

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
const cartSrcForWhy = fs.readFileSync(path.join(ROOT, 'examples/cart.volt'), 'utf8');
const cartBreakRes = await breakVolt(cartSrcForWhy, { iterations: 400, maxSteps: 6, seed: 42 });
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
  const netWasm = compileVolt(`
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
  const netApp = await mountVoltBytes(netWasm, netRoot, { allow: 'storage' });
  netApp.runTransaction('do_fetch', () => netApp.exports.do_fetch(), []);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCalled, 0, 'Unauthorized network host must not invoke fetch()');
  assert.ok(netRoot.children[0].children[0].nodeValue.includes('Security policy blocked'));

  // 17b. Verify `<script>` element & `javascript:` style URL are blocked
  const xssWasm = compileVolt(`
  style { .box { position: fixed; } }
  state href: str = "https://volt.dev"
  fn inject_js() { href = "javascript:alert(1)" }
  view { a(href={href}) { "link" } }
  `);
  const xssRoot = makeFakeEl('div');
  let panicMsg = '';
  const xssApp = await mountVoltBytes(xssWasm, xssRoot, { onPanic: (e) => { panicMsg = e.message; } });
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
const mcpIr = analyzeVolt(`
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
assert.match(dts, /'volt-shop': VoltWidget;/);
console.log('   OK: I18 WebMCP `confirm` schemas & H6 `.d.ts` declarations verified');

// 19. I10 `migrate` blocks & versioned storage upgrade
console.log('19. Testing I10 `migrate` blocks & versioned storage upgrade...');
assert.throws(
  () => compileVolt(`
  state score: i32 = 0
  persist score as "score_k" version 2
  view { p { {score} } }
  `),
  /\[V0405\]/
);

const migWasm = compileVolt(`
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
  const storage = { 'volt:score_k': '7', 'volt:score_k:v': '1' };
  const migRoot = globalThis.document.createElement('div');
  await mountVoltBytes(migWasm, migRoot, { storage });
  assert.equal(migRoot.children[0].children[0].nodeValue, '70');
  assert.equal(storage['volt:score_k'], '70');
  assert.equal(storage['volt:score_k:v'], '2');
} finally {
  globalThis.document = prevDocMig;
}
console.log('   OK: I10 `migrate` v1 -> v2 upgrade & V0405 check verified');

// 20. D3 Volt LSP (diagnostics, completion, definition, hover)
console.log('20. Testing D3 `volt-lsp` JSON-RPC handlers...');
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
console.log('   OK: D3 `volt-lsp` diagnostics, completion, definition, and hover verified');

// 21. I17 Native `preview fn(...)` expression inside `.volt`
console.log('21. Testing I17 native `preview fn(...)` expression...');
const prevWasm = compileVolt(`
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
prevInst.exports.__volt_init(0);
const initSlotUpdates = mockPrev.getSlotUpdates();
prevInst.exports.check_both();
assert.equal(mockPrev.slots.get(0).value, 10);
assert.equal(mockPrev.getSlotUpdates(), initSlotUpdates, 'preview must not flush DOM slots');

// Read can_sub_5 and can_sub_20 via globals buffer
prevInst.exports.__volt_save_globals();
const prevBuf = prevInst.exports.__volt_get_globals_buf();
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

const counterSrc22 = fs.readFileSync(path.join(ROOT, 'examples/counter.volt'), 'utf8');
const counterWasm22 = compileVolt(counterSrc22);
const preHtml = await prerenderVoltHtml(counterWasm22);
assert.match(preHtml, /<button[^>]*>\+<\/button>/);

const benchSrc22 = fs.readFileSync(path.join(ROOT, 'examples/js-framework-bench.volt'), 'utf8');
const benchWasm22 = compileVolt(benchSrc22);
assert.equal(WebAssembly.validate(benchWasm22), true);
const mockBench22 = createMockEnv();
const benchInst22 = (await WebAssembly.instantiate(benchWasm22, { env: mockBench22.env })).instance;
mockBench22.setInstance(benchInst22);
benchInst22.exports.__volt_init(0);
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
const sharedIr23 = analyzeVolt(sharedSrc23);
assert.equal(sharedIr23.states.get('count').isShared, true);
assert.equal(sharedIr23.states.get('label').isShared, false);
const sharedWasm23 = compileVolt(sharedSrc23);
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
  const app23 = await mountVoltBytes(sharedWasm23, root23, { clientId: 'c1' });
  // Verify I3 binary command buffer is active and updates DOM
  const tx = app23.dispatchShared('add', 5);
  assert.equal(tx.ok, true);
  assert.equal(app23.exports.__volt_get_cmd_len(), 0, 'cmd buffer must be flushed & reset after transaction');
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
