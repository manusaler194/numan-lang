import { performance } from 'node:perf_hooks';
import { compileNuman } from '../src/compiler.mjs';

const listSrc = `
struct Row { id: i32, label: i32 }
state rows: List<Row> = []
state next_id: i32 = 1

fn create_1000() {
  rows.clear()
  let i: i32 = 0
  while i < 1000 {
    rows.push(Row { id: next_id, label: i })
    next_id = next_id + 1
    i = i + 1
  }
}

fn append_100() {
  let i: i32 = 0
  while i < 100 {
    rows.push(Row { id: next_id, label: i })
    next_id = next_id + 1
    i = i + 1
  }
}

fn clear_rows() {
  rows.clear()
}

view {
  ul {
    for r in rows key r.id {
      li { {r.label} }
    }
  }
}
`;

const wasm = compileNuman(listSrc);
let domOps = 0;
let memory = null;
const rowsMap = new Map();
let seen = new Set();
let nextNode = 1;
const env = {
  create_el: () => { domOps++; return nextNode++; },
  set_attr: () => { domOps++; },
  append: () => { domOps++; },
  create_text: () => { domOps++; return nextNode++; },
  create_slot: () => nextNode++, update_slot: () => {}, on_click: () => {},
  create_if_slot: () => nextNode++, update_if_slot: () => {},
  create_slot_f64: () => nextNode++, update_slot_f64: () => {},
  create_slot_str: () => nextNode++, update_slot_str: () => {},
  create_for_slot: () => nextNode++, clear_for_slot: () => { domOps++; return 1; },
  register_attr_slot: () => {}, update_attr_str: () => {}, update_attr_i32: () => {},
  on_click_arg: () => {}, on_input: () => {}, on_submit: () => {},
  create_text_str: () => { domOps++; return nextNode++; },
  create_text_i32: () => { domOps++; return nextNode++; },
  create_text_f64: () => { domOps++; return nextNode++; },
  set_prop_bool: () => {}, on_change_arg: () => {}, set_attr_str_ptr: () => {},
  numan_panic: () => {}, can_undo: () => 0, can_redo: () => 0, on_history_click: () => {},
  inject_style: () => {}, i32_to_str: () => 0, f64_to_str: () => 0, bool_to_str: () => 0,
  spawn_worker_0: () => {}, spawn_worker_1: () => {},
  begin_keyed_for: () => { seen = new Set(); },
  enter_keyed_row: (_s, k) => {
    seen.add(k);
    if (rowsMap.has(k)) return -1;
    const id = nextNode++;
    rowsMap.set(k, id);
    domOps++;
    return id;
  },
  end_keyed_for: () => {
    for (const k of rowsMap.keys()) {
      if (!seen.has(k)) { rowsMap.delete(k); domOps++; }
    }
  },
  load_persist_i32: (_kp, _kl, d) => d, save_persist_i32: () => {},
  load_persist_str: (_kp, _kl, d) => d, save_persist_str: () => {},
  set_timeout: () => {}, set_interval: () => {}, fetch_text_cb: () => {},
  get_route: () => 0, set_route: () => {},
  get_persist_version: (_kp, _kl, v) => v
};

const { instance } = await WebAssembly.instantiate(wasm, { env });
memory = instance.exports.memory;
instance.exports.__numan_init(0);

const measure = (name, fn) => {
  domOps = 0;
  const t0 = performance.now();
  fn();
  const ms = performance.now() - t0;
  console.log(`  ${name.padEnd(24)} ${ms.toFixed(2)} ms | ${domOps} DOM ops`);
};

console.log(`NUMAN List Benchmark (binary=${wasm.length} bytes):`);
measure('create 1,000 rows', () => instance.exports.create_1000());
measure('append 100 rows (keyed)', () => instance.exports.append_100());
measure('clear 1,100 rows', () => instance.exports.clear_rows());
