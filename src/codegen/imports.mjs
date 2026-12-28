import { TYPE, wasmType } from './encoding.mjs';

/**
 * Builds the Wasm import table (runtime bridge + user `extern fn` declarations).
 * @param {ReturnType<import('../analyzer.mjs').analyze>} ir
 */
export function buildWasmImports(ir) {
  const imports = [
    { name: 'create_el', params: [TYPE.I32, TYPE.I32], results: [TYPE.I32] },                       // 0
    { name: 'set_attr', params: [TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], results: [] }, // 1
    { name: 'append', params: [TYPE.I32, TYPE.I32], results: [] },                                 // 2
    { name: 'create_text', params: [TYPE.I32, TYPE.I32], results: [TYPE.I32] },                    // 3
    { name: 'create_slot', params: [TYPE.I32, TYPE.I32], results: [TYPE.I32] },                    // 4
    { name: 'update_slot', params: [TYPE.I32, TYPE.I32], results: [] },                            // 5
    { name: 'on_click', params: [TYPE.I32, TYPE.I32], results: [] },                               // 6
    { name: 'create_if_slot', params: [TYPE.I32, TYPE.I32], results: [TYPE.I32] },                 // 7
    { name: 'update_if_slot', params: [TYPE.I32, TYPE.I32], results: [] },                         // 8
    { name: 'create_slot_f64', params: [TYPE.I32, TYPE.F64], results: [TYPE.I32] },                // 9
    { name: 'update_slot_f64', params: [TYPE.I32, TYPE.F64], results: [] },                        // 10
    { name: 'create_slot_str', params: [TYPE.I32, TYPE.I32], results: [TYPE.I32] },                // 11
    { name: 'update_slot_str', params: [TYPE.I32, TYPE.I32], results: [] },                        // 12
    { name: 'create_for_slot', params: [TYPE.I32], results: [TYPE.I32] },                          // 13
    { name: 'clear_for_slot', params: [TYPE.I32], results: [TYPE.I32] },                           // 14
    { name: 'register_attr_slot', params: [TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], results: [] }, // 15
    { name: 'update_attr_str', params: [TYPE.I32, TYPE.I32], results: [] },                        // 16
    { name: 'update_attr_i32', params: [TYPE.I32, TYPE.I32], results: [] },                        // 17
    { name: 'on_click_arg', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [] },                 // 18
    { name: 'on_input', params: [TYPE.I32, TYPE.I32], results: [] },                               // 19
    { name: 'on_submit', params: [TYPE.I32, TYPE.I32], results: [] },                              // 20
    { name: 'create_text_str', params: [TYPE.I32], results: [TYPE.I32] },                          // 21
    { name: 'create_text_i32', params: [TYPE.I32], results: [TYPE.I32] },                          // 22
    { name: 'create_text_f64', params: [TYPE.F64], results: [TYPE.I32] },                          // 23
    { name: 'set_prop_bool', params: [TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], results: [] },      // 24
    { name: 'on_change_arg', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [] },                // 25
    { name: 'set_attr_str_ptr', params: [TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], results: [] },   // 26
    { name: 'numan_panic', params: [TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], results: [] },         // 27
    { module: 'env', name: 'can_undo', params: [], results: [TYPE.I32] },                          // 28
    { module: 'env', name: 'can_redo', params: [], results: [TYPE.I32] },                          // 29
    { module: 'env', name: 'on_history_click', params: [TYPE.I32, TYPE.I32], results: [] },        // 30
    { module: 'env', name: 'inject_style', params: [TYPE.I32, TYPE.I32], results: [] },            // 31
    { module: 'env', name: 'i32_to_str', params: [TYPE.I32], results: [TYPE.I32] },                // 32
    { module: 'env', name: 'f64_to_str', params: [TYPE.F64], results: [TYPE.I32] },                // 33
    { module: 'env', name: 'bool_to_str', params: [TYPE.I32], results: [TYPE.I32] },               // 34
    { module: 'env', name: 'spawn_worker_0', params: [TYPE.I32, TYPE.I32], results: [] },          // 35
    { module: 'env', name: 'spawn_worker_1', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [] }, // 36
    { module: 'env', name: 'begin_keyed_for', params: [TYPE.I32], results: [] },                   // 37
    { module: 'env', name: 'enter_keyed_row', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [TYPE.I32] }, // 38
    { module: 'env', name: 'end_keyed_for', params: [TYPE.I32], results: [] },                     // 39
    { module: 'env', name: 'load_persist_i32', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [TYPE.I32] }, // 40
    { module: 'env', name: 'save_persist_i32', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [] }, // 41
    { module: 'env', name: 'load_persist_str', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [TYPE.I32] }, // 42
    { module: 'env', name: 'save_persist_str', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [] }, // 43
    { module: 'env', name: 'set_timeout', params: [TYPE.I32, TYPE.I32], results: [] },              // 44
    { module: 'env', name: 'set_interval', params: [TYPE.I32, TYPE.I32], results: [] },             // 45
    { module: 'env', name: 'fetch_text_cb', params: [TYPE.I32, TYPE.I32], results: [] },            // 46
    { module: 'env', name: 'get_route', params: [], results: [TYPE.I32] },                          // 47
    { module: 'env', name: 'set_route', params: [TYPE.I32], results: [] },                          // 48
    { module: 'env', name: 'get_persist_version', params: [TYPE.I32, TYPE.I32, TYPE.I32], results: [TYPE.I32] } // 49
  ];

  const externFnIndex = new Map();
  for (const [exName, ex] of (ir.externs || new Map()).entries()) {
    externFnIndex.set(exName, imports.length);
    imports.push({
      module: 'extern',
      name: exName,
      params: ex.params.map((p) => wasmType(p.varType)),
      results: ex.returnType === 'void' ? [] : [wasmType(ex.returnType)]
    });
  }

  return { imports, externFnIndex };
}
