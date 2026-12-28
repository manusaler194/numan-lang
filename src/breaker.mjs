import { compileVoltWithMeta } from './compiler.mjs';

/**
 * Deterministic PRNG (Mulberry32) so `volt break` results are reproducible.
 */
function createRng(seed = 42) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createHeadlessEnv(wasmRef, pendingFetches = []) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let lastPanic = null;
  let listSizes = new Map();
  let nextNode = 1;

  const readLenStr = (ptr) => {
    const mem = wasmRef.memory;
    const len = new DataView(mem.buffer).getInt32(ptr, true);
    return decoder.decode(new Uint8Array(mem.buffer, ptr + 4, len));
  };

  const writeLenStr = (text) => {
    const bytes = encoder.encode(text);
    const ptr = wasmRef.exports.__volt_alloc(4 + bytes.length);
    const mem = wasmRef.memory;
    new DataView(mem.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(mem.buffer, ptr + 4, bytes.length).set(bytes);
    return ptr;
  };

  const env = {
    create_el: () => nextNode++,
    set_attr: () => {},
    append: () => {},
    create_text: () => nextNode++,
    create_slot: () => nextNode++,
    update_slot: () => {},
    on_click: () => {},
    create_if_slot: () => nextNode++,
    update_if_slot: () => {},
    create_slot_f64: () => nextNode++,
    update_slot_f64: () => {},
    create_slot_str: () => nextNode++,
    update_slot_str: () => {},
    create_for_slot: (id) => {
      listSizes.set(id, 0);
      return nextNode++;
    },
    clear_for_slot: (id) => {
      listSizes.set(id, 0);
      return 1;
    },
    register_attr_slot: () => {},
    update_attr_str: () => {},
    update_attr_i32: () => {},
    on_click_arg: () => {},
    on_input: () => {},
    on_submit: () => {},
    create_text_str: () => nextNode++,
    create_text_i32: () => nextNode++,
    create_text_f64: () => nextNode++,
    set_prop_bool: () => {},
    on_change_arg: () => {},
    set_attr_str_ptr: () => {},
    volt_panic: (code, line, a, b) => {
      let message = `Runtime panic (code ${code}) at line ${line}`;
      if (code === 1) message = `Index out of bounds at line ${line}: index ${a}, length ${b}`;
      else if (code === 2) message = `Division or modulo by zero at line ${line}`;
      else if (code === 3) message = `Invariant violated at line ${line}: "${readLenStr(b)}"`;
      else if (code === 4) message = `Memory budget exceeded: ${a} bytes > ${b} bytes`;
      else if (code === 5) message = `Assertion failed at line ${line}`;
      lastPanic = { code, line, a, b, message };
    },
    can_undo: () => 0,
    can_redo: () => 0,
    on_history_click: () => {},
    inject_style: () => {},
    i32_to_str: (val) => writeLenStr(String(val)),
    f64_to_str: (val) => writeLenStr(Number(val.toFixed(4)).toString()),
    bool_to_str: (val) => writeLenStr(val ? 'true' : 'false'),
    spawn_worker_0: () => {},
    spawn_worker_1: () => {},
    begin_keyed_for: () => {},
    enter_keyed_row: () => 1,
    end_keyed_for: () => {},
    load_persist_i32: (_kp, _kl, defVal) => defVal,
    save_persist_i32: () => {},
    load_persist_str: (_kp, _kl, defPtr) => defPtr,
    save_persist_str: () => {},
    set_timeout: () => {},
    set_interval: () => {},
    fetch_text_cb: (urlPtr, fnIdx) => {
      pendingFetches.push({ url: readLenStr(urlPtr), fnIdx });
    },
    get_route: () => writeLenStr('/'),
    set_route: () => {},
    get_persist_version: (_kp, _kl, expectedVer) => expectedVer
  };

  return {
    env,
    writeLenStr,
    getLastPanic: () => lastPanic,
    clearLastPanic: () => { lastPanic = null; }
  };
}

/**
 * Runs a single event sequence against a fresh Wasm instance.
 * Returns { failed: boolean, error, failStepIndex }.
 */
async function runSequence(wasmBytes, ir, steps, { failOnInvariantOnly = false, networkChaos = false, rng = null } = {}) {
  const wasmRef = { memory: null, exports: null };
  const pendingFetches = [];
  const h = createHeadlessEnv(wasmRef, pendingFetches);
  const { instance } = await WebAssembly.instantiate(wasmBytes, { env: h.env });
  wasmRef.exports = instance.exports;
  wasmRef.memory = instance.exports.memory;
  instance.exports.__volt_init(0);

  const deliverFetch = (req, isOk, payload) => {
    const resPtr = wasmRef.exports.__volt_alloc(16);
    const dv = new DataView(wasmRef.memory.buffer);
    dv.setInt32(resPtr, isOk ? 0 : 1, true);
    dv.setInt32(resPtr + 8, h.writeLenStr(payload), true);
    wasmRef.exports[`__fn_${req.fnIdx}`](resPtr);
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const fnDef = ir.functions.get(step.fn);
    if (!fnDef) continue;
    const wasmArgs = step.args.map((a, idx) => {
      const pType = fnDef.params[idx]?.varType;
      if (pType === 'str') return h.writeLenStr(String(a));
      if (pType === 'bool') return a ? 1 : 0;
      return a;
    });
    h.clearLastPanic();
    try {
      instance.exports[step.fn](...wasmArgs);
      if (networkChaos && pendingFetches.length > 0 && rng) {
        // Out-of-order / duplicate / error network chaos delivery
        const idx = Math.floor(rng() * pendingFetches.length);
        const req = pendingFetches.splice(idx, 1)[0];
        const isOk = rng() > 0.35;
        deliverFetch(req, isOk, isOk ? '{"ok":true}' : 'HTTP 503');
        if (rng() < 0.25) deliverFetch(req, isOk, '{"ok":true}'); // duplicate
      }
    } catch {
      const err = h.getLastPanic() || { code: 0, line: 0, message: 'Wasm trap' };
      if (failOnInvariantOnly && err.code !== 3) {
        return { failed: false, error: null, failStepIndex: -1 };
      }
      return { failed: true, error: err, failStepIndex: i };
    }
  }
  return { failed: false, error: null, failStepIndex: -1 };
}

/**
 * Searches for the shortest sequence of event calls that violates an invariant
 * or triggers a runtime panic (`volt break`).
 * 100% browser-compatible.
 * @param {string} source
 * @param {{ iterations?: number, maxSteps?: number, seed?: number, invariantOnly?: boolean }} [opts]
 */
export async function breakVolt(source, opts = {}) {
  const iterations = opts.iterations ?? 400;
  const maxSteps = opts.maxSteps ?? 10;
  const seed = opts.seed ?? 42;
  const invariantOnly = opts.invariantOnly ?? true;
  const networkChaos = opts.networkChaos ?? false;

  const { wasm, ir } = compileVoltWithMeta(source);
  const rng = createRng(seed);

  // Candidate event functions: void functions (public handlers/actions)
  const candidates = Array.from(ir.functions.values()).filter((fn) => {
    if (fn.returnType !== 'void') return false;
    if (fn.name.startsWith('stress_')) return false;
    return fn.params.every((p) => ['i32', 'f64', 'bool', 'str'].includes(p.varType));
  });

  if (candidates.length === 0) {
    return { broken: false, tested: 0, reason: 'No event functions found' };
  }

  const I32_POOL = [0, 1, -1, 5, 10, 100, -100, 2147483647, -2147483648];
  const F64_POOL = [0.0, -0.0, 1.5, -1.5, 10.0, 1e6, -1e6];
  const STR_POOL = ['', 'a', 'hello', '0', '-1', '<script>alert(1)</script>', 'x'.repeat(64)];

  const sampleParam = (p) => {
    if (p.varType === 'i32') return I32_POOL[Math.floor(rng() * I32_POOL.length)];
    if (p.varType === 'f64') return F64_POOL[Math.floor(rng() * F64_POOL.length)];
    if (p.varType === 'bool') return rng() < 0.5;
    if (p.varType === 'str') return STR_POOL[Math.floor(rng() * STR_POOL.length)];
    return 0;
  };

  const sampleArgs = (fn) => fn.params.map((p) => sampleParam(p));

  // Invariant-focused weighting: give 3x weight to functions mutating states referenced in invariants
  const collectExprVars = (expr, out) => {
    if (!expr || typeof expr !== 'object') return;
    if (expr.kind === 'Var' && expr.name) out.add(expr.name);
    for (const val of Object.values(expr)) {
      if (Array.isArray(val)) {
        for (const item of val) collectExprVars(item, out);
      } else if (val && typeof val === 'object') {
        collectExprVars(val, out);
      }
    }
  };

  const invariantStates = new Set();
  for (const inv of ir.invariants || []) {
    collectExprVars(inv.expr, invariantStates);
  }

  const weightedCandidates = [];
  for (const fn of candidates) {
    const mutated = ir.fnMutatedStates?.get(fn.name);
    let touchesInvariant = false;
    if (mutated && invariantStates.size > 0) {
      for (const s of mutated) {
        if (invariantStates.has(s)) {
          touchesInvariant = true;
          break;
        }
      }
    }
    const weight = touchesInvariant ? 3 : 1;
    for (let w = 0; w < weight; w++) weightedCandidates.push(fn);
  }

  const pickCandidate = () => weightedCandidates[Math.floor(rng() * weightedCandidates.length)];

  const mutateSequence = (base) => {
    const seq = base.map((s) => ({ fn: s.fn, args: s.args.slice() }));
    const op = Math.floor(rng() * 5);
    if (op === 0 && seq.length < maxSteps) {
      // Insert a weighted step
      const fn = pickCandidate();
      const pos = Math.floor(rng() * (seq.length + 1));
      seq.splice(pos, 0, { fn: fn.name, args: sampleArgs(fn) });
    } else if (op === 1 && seq.length > 1) {
      // Delete a step
      seq.splice(Math.floor(rng() * seq.length), 1);
    } else if (op === 2 && seq.length >= 2) {
      // Swap two steps
      const i = Math.floor(rng() * seq.length);
      const j = Math.floor(rng() * seq.length);
      const tmp = seq[i];
      seq[i] = seq[j];
      seq[j] = tmp;
    } else if (op === 3 && seq.length < maxSteps && seq.length > 0) {
      // Duplicate a step
      const idx = Math.floor(rng() * seq.length);
      seq.splice(idx, 0, { fn: seq[idx].fn, args: seq[idx].args.slice() });
    } else if (seq.length > 0) {
      // Mutate an argument to a boundary value
      const idx = Math.floor(rng() * seq.length);
      const fnDef = ir.functions.get(seq[idx].fn);
      if (fnDef && fnDef.params.length > 0) {
        const pIdx = Math.floor(rng() * fnDef.params.length);
        seq[idx].args[pIdx] = sampleParam(fnDef.params[pIdx]);
      } else {
        const fn = pickCandidate();
        seq[idx] = { fn: fn.name, args: sampleArgs(fn) };
      }
    }
    return seq;
  };

  const MAX_CORPUS = 24;
  const corpus = [];
  const corpusSigs = new Set();

  let tested = 0;
  for (let it = 0; it < iterations; it++) {
    let seq;
    if (corpus.length > 0 && it % 2 === 1) {
      const parent = corpus[Math.floor(rng() * corpus.length)];
      seq = mutateSequence(parent);
    } else {
      const len = 1 + Math.floor(rng() * maxSteps);
      seq = [];
      for (let s = 0; s < len; s++) {
        const fn = pickCandidate();
        seq.push({ fn: fn.name, args: sampleArgs(fn) });
      }
    }
    tested++;
    const res = await runSequence(wasm, ir, seq, {
      failOnInvariantOnly: invariantOnly && ir.invariants.length > 0,
      networkChaos,
      rng
    });
    if (!res.failed && corpus.length < MAX_CORPUS) {
      const sig = seq.map((s) => s.fn).join('>');
      if (!corpusSigs.has(sig)) {
        corpusSigs.add(sig);
        corpus.push(seq);
      }
    }
    if (res.failed) {
      // Shrink to a minimal failing subsequence (single-step + pair deletion)
      let minimal = seq.slice(0, res.failStepIndex + 1);
      const isFail = async (cand) => {
        const c = await runSequence(wasm, ir, cand, { failOnInvariantOnly: invariantOnly && ir.invariants.length > 0 });
        return c.failed && c.error.code === res.error.code;
      };
      let improved = true;
      while (improved) {
        improved = false;
        for (let i = 0; i < minimal.length; i++) {
          if (minimal.length <= 1) break;
          const candidate = minimal.slice(0, i).concat(minimal.slice(i + 1));
          if (await isFail(candidate)) {
            minimal = candidate;
            improved = true;
            break;
          }
        }
        if (improved || minimal.length <= 2) continue;
        for (let i = 0; i < minimal.length && !improved; i++) {
          for (let j = i + 1; j < minimal.length; j++) {
            const candidate = minimal.filter((_, k) => k !== i && k !== j);
            if (candidate.length > 0 && await isFail(candidate)) {
              minimal = candidate;
              improved = true;
              break;
            }
          }
        }
      }
      return {
        broken: true,
        tested,
        error: res.error,
        steps: minimal,
        replay: {
          version: 1,
          seed,
          wasmBytes: wasm.length,
          steps: minimal,
          error: res.error
        }
      };
    }
  }

  return { broken: false, tested };
}

/**
 * Deterministically replays a `.voltreplay` JSON object against compiled Volt source.
 * @param {string} source
 * @param {{ steps: Array<{ fn: string, args: any[] }> }} replay
 */
export async function replayVolt(source, replay) {
  const { wasm, ir } = compileVoltWithMeta(source);
  const res = await runSequence(wasm, ir, replay.steps, { failOnInvariantOnly: false });
  return {
    stepsRun: res.failed ? res.failStepIndex + 1 : replay.steps.length,
    failed: res.failed,
    error: res.error
  };
}

/**
 * Replays a `.voltreplay` session and traces every step that mutated `stateName` (I20: `volt why`).
 * @param {string} source
 * @param {{ steps: Array<{ fn: string, args: any[] }> }} replay
 * @param {string} stateName
 */
export async function whyReplay(source, replay, stateName) {
  const { wasm, ir } = compileVoltWithMeta(source);
  const stateList = Array.from(ir.states.values());
  const stateIdx = stateList.findIndex((s) => s.name === stateName);
  if (stateIdx === -1) {
    throw new Error(`Unknown state '${stateName}'`);
  }
  const st = stateList[stateIdx];

  const wasmRef = { memory: null, exports: null };
  const h = createHeadlessEnv(wasmRef, []);
  const { instance } = await WebAssembly.instantiate(wasm, { env: h.env });
  wasmRef.exports = instance.exports;
  wasmRef.memory = instance.exports.memory;
  instance.exports.__volt_init(0);

  const decoder = new TextDecoder();
  const readLenStr = (ptr) => {
    if (!ptr) return '';
    const dv = new DataView(wasmRef.memory.buffer);
    const len = dv.getInt32(ptr, true);
    return decoder.decode(new Uint8Array(wasmRef.memory.buffer, ptr + 4, len));
  };

  const readStateValue = () => {
    instance.exports.__volt_save_globals();
    const buf = instance.exports.__volt_get_globals_buf();
    const dv = new DataView(wasmRef.memory.buffer);
    const off = buf + stateIdx * 8;
    if (st.varType === 'f64') return Number(dv.getFloat64(off, true).toFixed(6));
    if (st.varType === 'bool') return dv.getInt32(off, true) !== 0;
    if (st.varType === 'str') return readLenStr(dv.getInt32(off, true));
    if (st.varType.startsWith('List<') || st.varType.startsWith('Map<')) {
      const ptr = dv.getInt32(off, true);
      return ptr ? `len=${dv.getInt32(ptr, true)}` : 'len=0';
    }
    return dv.getInt32(off, true);
  };

  const initialValue = readStateValue();
  const changes = [];
  let lastValidValue = initialValue;

  for (let i = 0; i < replay.steps.length; i++) {
    const step = replay.steps[i];
    const fnDef = ir.functions.get(step.fn);
    if (!fnDef) continue;
    const before = readStateValue();
    const wasmArgs = step.args.map((a, idx) => {
      const pType = fnDef.params[idx]?.varType;
      if (pType === 'str') return h.writeLenStr(String(a));
      if (pType === 'bool') return a ? 1 : 0;
      return a;
    });
    h.clearLastPanic();
    let rolledBack = false;
    let error = null;
    try {
      instance.exports[step.fn](...wasmArgs);
    } catch {
      rolledBack = true;
      error = h.getLastPanic() || { code: 0, line: 0, message: 'Wasm trap' };
    }
    const after = rolledBack ? before : readStateValue();
    if (!rolledBack) lastValidValue = after;
    if (rolledBack || JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({
        step: i + 1,
        fn: step.fn,
        args: step.args,
        line: fnDef.line,
        before,
        after,
        rolledBack,
        error
      });
    }
    if (rolledBack) break;
  }

  return {
    stateName,
    varType: st.varType,
    initialValue,
    finalValue: lastValidValue,
    changes
  };
}

/**
 * Executes `__volt_init(0)` in Node against a lightweight DOM tree to produce
 * pre-rendered HTML for instant-paint `--target static-html` builds (I7).
 * @param {Uint8Array} wasmBytes
 */
export async function prerenderVoltHtml(wasmBytes) {
  const wasmRef = { memory: null, exports: null };
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const nodes = [{ kind: 'root', children: [] }];
  const slots = new Map();
  const attrSlots = new Map();
  const ifSlots = new Map();
  const forSlots = new Map();
  const styles = [];

  const readStr = (ptr, len) => decoder.decode(new Uint8Array(wasmRef.memory.buffer, ptr, len));
  const readLenStr = (ptr) => {
    const len = new DataView(wasmRef.memory.buffer).getInt32(ptr, true);
    return readStr(ptr + 4, len);
  };
  const writeLenStr = (text) => {
    const bytes = encoder.encode(text);
    const ptr = wasmRef.exports.__volt_alloc(4 + bytes.length);
    new DataView(wasmRef.memory.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(wasmRef.memory.buffer, ptr + 4, bytes.length).set(bytes);
    return ptr;
  };
  const addNode = (n) => {
    const id = nodes.length;
    nodes.push(n);
    return id;
  };

  const base = createHeadlessEnv(wasmRef, []);
  const env = {
    ...base.env,
    create_el: (ptr, len) => addNode({ kind: 'el', tag: readStr(ptr, len), attrs: {}, children: [] }),
    set_attr: (elId, kp, kl, vp, vl) => {
      const n = nodes[elId];
      if (n && n.attrs) n.attrs[readStr(kp, kl)] = readStr(vp, vl);
    },
    set_attr_str_ptr: (elId, kp, kl, sp) => {
      const n = nodes[elId];
      if (n && n.attrs) n.attrs[readStr(kp, kl)] = readLenStr(sp);
    },
    append: (pId, cId) => {
      if (nodes[pId] && nodes[cId]) nodes[pId].children.push(nodes[cId]);
    },
    create_text: (ptr, len) => addNode({ kind: 'text', text: readStr(ptr, len) }),
    create_text_str: (sp) => addNode({ kind: 'text', text: readLenStr(sp) }),
    create_text_i32: (v) => addNode({ kind: 'text', text: String(v) }),
    create_text_f64: (v) => addNode({ kind: 'text', text: Number(v.toFixed(4)).toString() }),
    create_slot: (id, v) => {
      const n = { kind: 'text', text: String(v) };
      slots.set(id, n);
      return addNode(n);
    },
    create_slot_f64: (id, v) => {
      const n = { kind: 'text', text: Number(v.toFixed(4)).toString() };
      slots.set(id, n);
      return addNode(n);
    },
    create_slot_str: (id, sp) => {
      const n = { kind: 'text', text: readLenStr(sp) };
      slots.set(id, n);
      return addNode(n);
    },
    create_if_slot: (id, vis) => {
      const n = { kind: 'el', tag: 'span', attrs: { style: 'display:contents' }, children: [], visible: Boolean(vis) };
      ifSlots.set(id, n);
      return addNode(n);
    },
    create_for_slot: (id) => {
      const n = { kind: 'el', tag: 'span', attrs: { style: 'display:contents' }, children: [] };
      forSlots.set(id, n);
      return addNode(n);
    },
    register_attr_slot: (elId, id, kp, kl) => {
      attrSlots.set(id, { node: nodes[elId], key: readStr(kp, kl) });
    },
    update_attr_str: (id, sp) => {
      const s = attrSlots.get(id);
      if (s?.node?.attrs) s.node.attrs[s.key] = readLenStr(sp);
    },
    update_attr_i32: (id, v) => {
      const s = attrSlots.get(id);
      if (s?.node?.attrs) s.node.attrs[s.key] = String(v);
    },
    inject_style: (ptr, len) => styles.push(readStr(ptr, len)),
    i32_to_str: (v) => writeLenStr(String(v)),
    f64_to_str: (v) => writeLenStr(Number(v.toFixed(4)).toString()),
    bool_to_str: (v) => writeLenStr(v ? 'true' : 'false')
  };

  const { instance } = await WebAssembly.instantiate(wasmBytes, { env });
  wasmRef.exports = instance.exports;
  wasmRef.memory = instance.exports.memory;
  instance.exports.__volt_init(0);

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
  const renderNode = (n) => {
    if (n.kind === 'text') return esc(n.text);
    if (n.visible === false) return '';
    const attrs = Object.entries(n.attrs || {}).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
    if (VOID_TAGS.has(n.tag)) return `<${n.tag}${attrs}>`;
    return `<${n.tag}${attrs}>${(n.children || []).map(renderNode).join('')}</${n.tag}>`;
  };

  const styleHtml = styles.length > 0 ? `<style>${styles.join('\n')}</style>` : '';
  return styleHtml + nodes[0].children.map(renderNode).join('');
}

// Canonical `numan` aliases alongside legacy `volt` names
export {
  breakVolt as breakNuman,
  replayVolt as replayNuman,
  prerenderVoltHtml as prerenderNumanHtml
};
