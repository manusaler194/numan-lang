import { NumanError } from './lexer.mjs';
import { lowerAsyncFunctions } from './analyzer/async.mjs';
import { createTypeChecker } from './analyzer/typecheck.mjs';
import { createUiExpander, measureUiDepth, evalConstExpr } from './analyzer/ui.mjs';
import {
  isListType, listElemType,
  isMapType, mapTypes,
  isOptionType, optionInnerType,
  isResultType, resultTypes,
  isFnType, parseFnType, formatFnType
} from './types.mjs';
export {
  isListType, listElemType,
  isMapType, mapTypes,
  isOptionType, optionInnerType,
  isResultType, resultTypes,
  isFnType, parseFnType, formatFnType
};

const LIST_MUTATORS = new Set(['push', 'pop', 'set', 'remove', 'clear']);

/**
 * Type-checks the AST, expands components, builds static data,
 * validates invariants/enums/history, and computes the compile-time
 * transitive reactive dependency graph.
 */
export function analyze(program, source = '') {
  const states = new Map();
  const functions = new Map();
  const externs = new Map();
  const components = new Map();
  const structs = new Map();
  const enums = new Map(); // name -> { name, variants: Map<variantName, tag:i32> }

  const rawStrings = new Map();
  const lenStrings = new Map();
  const dataChunks = [];
  let dataOffset = 0;

  const err = (msg, node, code = 'N0301') =>
    new NumanError(msg, node?.line || 0, node?.col || 1, source, code);

  const internRawString = (text) => {
    if (rawStrings.has(text)) return rawStrings.get(text);
    const bytes = new TextEncoder().encode(text);
    const entry = { offset: dataOffset, len: bytes.length, bytes };
    rawStrings.set(text, entry);
    dataChunks.push(bytes);
    dataOffset += bytes.length;
    return entry;
  };

  const internLenString = (text) => {
    if (lenStrings.has(text)) return lenStrings.get(text);
    const pad = (4 - (dataOffset % 4)) % 4;
    if (pad > 0) {
      dataChunks.push(new Uint8Array(pad));
      dataOffset += pad;
    }
    const utf8 = new TextEncoder().encode(text);
    const buf = new Uint8Array(4 + utf8.length);
    const dv = new DataView(buf.buffer);
    dv.setInt32(0, utf8.length, true);
    buf.set(utf8, 4);
    const entry = { offset: dataOffset, len: utf8.length };
    lenStrings.set(text, entry);
    dataChunks.push(buf);
    dataOffset += buf.length;
    return entry;
  };

  // 0a. Register enums
  for (const en of program.enums || []) {
    if (enums.has(en.name)) {
      throw err(`Duplicate enum '${en.name}'`, en, 'N0302');
    }
    const variants = new Map();
    en.variants.forEach((v, idx) => {
      if (variants.has(v)) throw err(`Duplicate variant '${v}' in enum '${en.name}'`, en, 'N0302');
      variants.set(v, idx);
    });
    enums.set(en.name, { name: en.name, variants });
  }

  // 0b. Register structs and compute field byte offsets (aligned)
  for (const st of program.structs || []) {
    if (structs.has(st.name)) {
      throw err(`Duplicate struct '${st.name}'`, st, 'N0303');
    }
    let offset = 0;
    const fields = new Map();
    for (const f of st.fields) {
      if (fields.has(f.name)) {
        throw err(`Duplicate field '${f.name}' in struct '${st.name}'`, st, 'N0303');
      }
      const size = f.varType === 'f64' ? 8 : 4;
      if (size === 8 && offset % 8 !== 0) offset += 4;
      fields.set(f.name, { name: f.name, varType: f.varType, offset });
      offset += size;
    }
    const totalSize = Math.max(8, (offset + 7) & ~7);
    structs.set(st.name, { name: st.name, fields, size: totalSize });
  }

  // 1. Register states
  let globalIdx = 0;
  for (const st of program.states) {
    if (states.has(st.name)) {
      throw err(`Duplicate state '${st.name}'`, st, 'N0304');
    }
    let initVal = 0;
    let initItems = null;
    if (isListType(st.varType)) {
      if (st.init.kind !== 'ListLit') {
        throw err(`List state '${st.name}' must be initialized with [...]`, st.init, 'N0305');
      }
      const elemT = listElemType(st.varType);
      if (structs.has(elemT)) {
        initItems = st.init.items.map((item) => {
          if (item.kind !== 'StructLit' || item.name !== elemT) {
            throw err(`Expected ${elemT} literal in List<${elemT}>`, item, 'N0305');
          }
          const stDef = structs.get(elemT);
          const fieldVals = new Map();
          for (const f of item.fields) {
            const fDef = stDef.fields.get(f.name);
            if (!fDef) throw err(`Unknown field '${f.name}' on '${elemT}'`, item, 'N0306');
            fieldVals.set(f.name, evalConstExpr(f.value, fDef.varType, internLenString, enums, err));
          }
          if (fieldVals.size !== stDef.fields.size) {
            throw err(`Incomplete ${elemT} literal`, item, 'N0306');
          }
          return { kind: 'struct', structDef: stDef, fieldVals };
        });
      } else {
        initItems = st.init.items.map((item) => evalConstExpr(item, elemT, internLenString, enums, err));
      }
      initVal = 0;
    } else if (isMapType(st.varType)) {
      if (st.init.kind !== 'MapLit') {
        throw err(`Map state '${st.name}' must be initialized with {}`, st.init, 'N0305');
      }
      initVal = 0;
    } else {
      initVal = evalConstExpr(st.init, st.varType, internLenString, enums, err);
    }
    states.set(st.name, {
      name: st.name,
      varType: st.varType,
      initVal,
      initItems,
      noHistory: Boolean(st.noHistory),
      isShared: Boolean(st.isShared),
      globalIdx: globalIdx++
    });
  }

  // 1b. Lower `async fn` with `await fetch_text(url)` into atomic continuation-passing phases
  lowerAsyncFunctions({
    program,
    states,
    getNextGlobalIdx: () => globalIdx++,
    internLenString,
    err
  });

  // 2. Register externs, functions & components
  for (const ex of program.externs || []) {
    if (externs.has(ex.name) || functions.has(ex.name)) {
      throw err(`Duplicate function '${ex.name}'`, ex, 'N0307');
    }
    externs.set(ex.name, ex);
  }
  for (const fn of program.functions) {
    if (functions.has(fn.name) || externs.has(fn.name)) {
      throw err(`Duplicate function '${fn.name}'`, fn, 'N0307');
    }
    functions.set(fn.name, fn);
  }
  for (const comp of program.components || []) {
    if (components.has(comp.name)) {
      throw err(`Duplicate component '${comp.name}'`, comp, 'N0307');
    }
    components.set(comp.name, comp);
  }

  const historyEnabled = (program.historyLimit || 0) > 0;

  // Helper: map structType -> state names containing that struct (for D10)
  const structTypeToStates = new Map();
  for (const [sName, st] of states.entries()) {
    if (structs.has(st.varType)) {
      if (!structTypeToStates.has(st.varType)) structTypeToStates.set(st.varType, []);
      structTypeToStates.get(st.varType).push(sName);
    } else if (isListType(st.varType) && structs.has(listElemType(st.varType))) {
      const elemT = listElemType(st.varType);
      if (!structTypeToStates.has(elemT)) structTypeToStates.set(elemT, []);
      structTypeToStates.get(elemT).push(sName);
    }
  }

  const fnLocalsMap = new Map();
  const fnReadStates = new Map();
  const fnCallGraph = new Map();
  const fnMutatedStates = new Map();
  const { checkExpr, checkBlock } = createTypeChecker({
    states, functions, externs, structs, enums,
    historyEnabled, structTypeToStates,
    fnLocalsMap, fnReadStates, fnCallGraph, fnMutatedStates,
    internLenString, err
  });

  for (const fn of program.functions) {
    const locals = new Map();
    for (const p of fn.params) {
      locals.set(p.name, { varType: p.varType, idx: locals.size });
    }
    const reads = new Set();
    const callees = new Set();
    const writes = new Set();
    checkBlock(fn.body, locals, fn, reads, callees, writes);
    if (fn.isWorker) {
      if (reads.size > 0 || writes.size > 0) {
        const bad = Array.from(reads)[0] || Array.from(writes)[0];
        throw err(`worker fn '${fn.name}' must be pure and cannot access state '${bad}'`, fn, 'N0390');
      }
    }
    fnLocalsMap.set(fn.name, locals);
    fnReadStates.set(fn.name, reads);
    fnCallGraph.set(fn.name, callees);
    fnMutatedStates.set(fn.name, writes);
  }

  // Transitive closure for fnReadStates & fnMutatedStates (fixes D9!)
  let changed = true;
  while (changed) {
    changed = false;
    for (const fnName of functions.keys()) {
      const reads = fnReadStates.get(fnName);
      const writes = fnMutatedStates.get(fnName);
      for (const callee of fnCallGraph.get(fnName)) {
        for (const r of fnReadStates.get(callee) || []) {
          if (!reads.has(r)) { reads.add(r); changed = true; }
        }
        for (const w of fnMutatedStates.get(callee) || []) {
          if (!writes.has(w)) { writes.add(w); changed = true; }
        }
      }
    }
  }
  for (const fn of program.functions) {
    if (fn.isWorker) {
      const reads = fnReadStates.get(fn.name);
      const writes = fnMutatedStates.get(fn.name);
      if (reads.size > 0 || writes.size > 0) {
        const bad = Array.from(reads)[0] || Array.from(writes)[0];
        throw err(`worker fn '${fn.name}' cannot transitively access state '${bad}'`, fn, 'N0390');
      }
    }
  }

  // 3b. Type-check inline `test` blocks
  const tests = [];
  for (let i = 0; i < (program.tests || []).length; i++) {
    const t = program.tests[i];
    const locals = new Map();
    const reads = new Set();
    const callees = new Set();
    const writes = new Set();
    checkBlock(t.body, locals, { name: `__test_${i}`, returnType: 'void' }, reads, callees, writes);
    tests.push({ id: i, name: t.name, body: t.body, locals, line: t.line });
  }

  // 3c. Validate persist declarations & compute schema signatures
  const persists = [];
  for (const p of program.persists || []) {
    const st = states.get(p.stateName);
    if (!st) throw err(`Cannot persist unknown state '${p.stateName}'`, p, 'N0401');
    let schemaSig = st.varType;
    const elemT = isListType(st.varType) ? listElemType(st.varType) : st.varType;
    if (structs.has(elemT)) {
      const stDef = structs.get(elemT);
      const fieldsSig = Array.from(stDef.fields.values()).map((f) => `${f.name}:${f.varType}`).join(',');
      schemaSig += `{${fieldsSig}}`;
    }
    persists.push({
      stateName: p.stateName,
      key: p.key,
      keyRef: internRawString(p.key),
      version: p.version,
      varType: st.varType,
      globalIdx: st.globalIdx,
      schemaSig
    });
  }

  // 3c2. Validate persist migrations (I10)
  const migrations = [];
  for (const m of program.migrations || []) {
    const p = persists.find((item) => item.stateName === m.stateName);
    if (!p) throw err(`Cannot migrate non-persisted state '${m.stateName}'`, m, 'N0403');
    if (m.fromVer < 1 || m.toVer <= m.fromVer || m.toVer > p.version) {
      throw err(`Invalid migration ${m.fromVer} -> ${m.toVer} for '${m.stateName}' (current version ${p.version})`, m, 'N0404');
    }
    const locals = new Map();
    checkBlock(m.body, locals, { name: `__migrate_${m.stateName}`, returnType: 'void' }, new Set(), new Set(), new Set());
    migrations.push({
      stateName: m.stateName,
      fromVer: m.fromVer,
      toVer: m.toVer,
      body: m.body,
      locals
    });
  }
  for (const p of persists) {
    if (p.version > 1 && !migrations.some((m) => m.stateName === p.stateName && m.toVer === p.version)) {
      throw err(`Persisted state '${p.stateName}' is at version ${p.version} without a 'migrate ${p.stateName} ... -> ${p.version}' block`, p, 'N0405');
    }
  }

  // 3d. Validate agent actions (I18)
  const agentActions = [];
  for (const act of program.agentActions || []) {
    const fn = functions.get(act.fnName);
    if (!fn) throw err(`Agent action references unknown function '${act.fnName}'`, act, 'N0402');
    if (fn.params.length !== act.params.length) {
      throw err(`Agent action '${act.fnName}' param count mismatch`, act, 'N0402');
    }
    agentActions.push(act);
  }

  // 3e. Type-check invariants (I14)
  const invariants = [];
  for (let i = 0; i < (program.invariants || []).length; i++) {
    const inv = program.invariants[i];
    const deps = new Set();
    const callees = new Set();
    const t = checkExpr(inv.expr, new Map(), deps, callees);
    for (const c of callees) {
      for (const r of fnReadStates.get(c) || []) deps.add(r);
    }
    if (t !== 'bool') {
      throw err(`Invariant '${inv.message}' must evaluate to bool, got ${t}`, inv, 'N0370');
    }
    const msgRef = internLenString(inv.message);
    invariants.push({ id: i, message: inv.message, msgRef, expr: inv.expr, deps, line: inv.line });
  }

  // 4. Expand reusable components inline in view (including local component state & fns!)
  const { expandUi } = createUiExpander({
    components, states, functions,
    fnLocalsMap, fnReadStates, fnCallGraph, fnMutatedStates,
    internLenString, enums, err,
    getNextGlobalIdx: () => globalIdx++,
    checkBlock
  });
  const expandedView = (program.view || []).flatMap((r) => expandUi(r));

  // 5. Analyze view and build reactive slots (with transitive callee deps & a11y warnings!)
  const slots = [];
  const warnings = [];
  const stateToSlots = new Map();
  for (const name of states.keys()) {
    stateToSlots.set(name, []);
  }
  stateToSlots.set('__history__', []);
  stateToSlots.set('__route__', []);

  const expandDeps = (deps, calledFns) => {
    for (const c of calledFns) {
      for (const r of fnReadStates.get(c) || []) deps.add(r);
    }
  };

  const registerSlotDeps = (slotId, deps) => {
    for (const dep of deps) {
      if (!stateToSlots.has(dep)) stateToSlots.set(dep, []);
      const list = stateToSlots.get(dep);
      if (!list.includes(slotId)) list.push(slotId);
    }
  };

  const walkUi = (node, uiLocals, insideFor, forDeps = null) => {
    if (node.kind === 'TextNode') {
      node.strRef = internRawString(node.value);
    } else if (node.kind === 'ReactiveText') {
      const deps = new Set();
      const callees = new Set();
      const t = checkExpr(node.expr, uiLocals, deps, callees);
      expandDeps(deps, callees);
      if (!['i32', 'f64', 'bool', 'str'].includes(t) && !enums.has(t)) {
        throw err(`Reactive expression cannot be ${t}`, node, 'N0385');
      }
      node.exprType = t;
      if (!insideFor) {
        const id = slots.length;
        node.slotId = id;
        slots.push({ id, kind: 'text', expr: node.expr, exprType: t, deps, line: node.line });
        registerSlotDeps(id, deps);
      } else if (forDeps) {
        for (const d of deps) forDeps.add(d);
      }
    } else if (node.kind === 'UiIf') {
      const deps = new Set();
      const callees = new Set();
      const t = checkExpr(node.cond, uiLocals, deps, callees);
      expandDeps(deps, callees);
      if (t !== 'bool') {
        throw err(`UI 'if' condition must be bool, got ${t}`, node, 'N0310');
      }
      if (!insideFor) {
        const id = slots.length;
        node.slotId = id;
        slots.push({ id, kind: 'if', expr: node.cond, deps, line: node.line });
        registerSlotDeps(id, deps);
      } else if (forDeps) {
        for (const d of deps) forDeps.add(d);
      }
      for (const child of node.children) {
        walkUi(child, uiLocals, insideFor, forDeps);
      }
    } else if (node.kind === 'UiFor') {
      const deps = new Set();
      const callees = new Set();
      const listType = checkExpr(node.listExpr, uiLocals, deps, callees);
      expandDeps(deps, callees);
      if (!isListType(listType)) {
        throw err(`'for' in view requires a List<T>, got ${listType}`, node, 'N0344');
      }
      const elemT = listElemType(listType);
      node.listType = listType;
      node.elemType = elemT;

      if (!insideFor) {
        const id = slots.length;
        node.slotId = id;
        const loopLocals = new Map(uiLocals);
        const nextLocal = 5;
        loopLocals.set(node.itemName, { varType: elemT, idx: 4 });
        if (node.indexName) loopLocals.set(node.indexName, { varType: 'i32', idx: 1 });
        node.loopLocals = loopLocals;

        if (node.keyExpr) {
          const kt = checkExpr(node.keyExpr, loopLocals, deps);
          if (!['i32', 'str', 'bool'].includes(kt)) {
            throw err(`'key' expression must be i32, str, or bool, got ${kt}`, node, 'N0387');
          }
          node.keyType = kt;
        }
        for (const child of node.children) walkUi(child, loopLocals, true, deps);
        node.maxDepth = measureUiDepth(node.children) + nextLocal;
        slots.push({ id, kind: 'for', node, deps, line: node.line });
        registerSlotDeps(id, deps);
      } else {
        // Nested `for` inside `for` (D8)
        node.isNested = true;
        const baseLocal = 20 + (uiLocals.get('__nested_offset')?.idx || 0);
        const loopLocals = new Map(uiLocals);
        loopLocals.set('__nested_offset', { varType: 'i32', idx: (uiLocals.get('__nested_offset')?.idx || 0) + 4 });
        node.nestedBaseLocal = baseLocal; // idx, len, ptr, item
        loopLocals.set(node.itemName, { varType: elemT, idx: baseLocal + 3 });
        if (node.indexName) loopLocals.set(node.indexName, { varType: 'i32', idx: baseLocal });
        node.loopLocals = loopLocals;
        for (const child of node.children) walkUi(child, loopLocals, true, forDeps);
      }
    } else if (node.kind === 'Element') {
      // Accessibility compile-time warnings (Phase 6 / D5)
      if (node.tag === 'img' && !node.attrs.some((a) => a.key === 'alt')) {
        warnings.push({ code: 'W0001', message: `<img> missing 'alt' attribute`, line: node.line });
      }
      if (node.tag === 'button' && node.children.length === 0 && !node.attrs.some((a) => a.key === 'aria_label')) {
        warnings.push({ code: 'W0002', message: `<button> has no accessible text`, line: node.line });
      }
      if (node.tag === 'input') {
        const inputType = node.attrs.find((a) => a.key === 'type' && a.kind === 'string')?.value;
        if (inputType !== 'checkbox' && !node.attrs.some((a) => a.key === 'placeholder' || a.key === 'aria_label')) {
          warnings.push({ code: 'W0003', message: `<input> missing 'placeholder' or 'aria_label'`, line: node.line });
        }
      }
      node.tagRef = internRawString(node.tag);
      for (const attr of node.attrs) {
        attr.keyRef = internRawString(attr.key);
        if (attr.kind === 'string') {
          attr.valRef = internRawString(attr.value);
        } else if (attr.kind === 'expr') {
          const deps = new Set();
          const callees = new Set();
          const t = checkExpr(attr.expr, uiLocals, deps, callees);
          expandDeps(deps, callees);
          if (!['i32', 'f64', 'bool', 'str'].includes(t) && !enums.has(t)) {
            throw err(`Attribute expression cannot be ${t}`, attr, 'N0385');
          }
          attr.exprType = t;
          if (!insideFor) {
            const id = slots.length;
            attr.slotId = id;
            slots.push({ id, kind: 'attr', attrName: attr.key, expr: attr.expr, exprType: t, deps, line: attr.line });
            registerSlotDeps(id, deps);
          } else if (forDeps) {
            for (const d of deps) forDeps.add(d);
          }
        } else if (attr.kind === 'handler') {
          if (attr.value === 'undo' || attr.value === 'redo') {
            if (!historyEnabled) {
              throw err(`Handler '${attr.value}' requires 'history limit N' declaration`, attr, 'N0325');
            }
            attr.isBuiltinHistory = true;
            continue;
          }
          const fn = functions.get(attr.value);
          if (!fn) {
            throw err(`Unknown handler function '${attr.value}'`, attr, 'N0321');
          }
          const args = attr.args || [];
          if (attr.key === 'on_input') {
            if (fn.params.length !== 1 || fn.params[0].varType !== 'str') {
              throw err(`on_input handler '${fn.name}' must take (str)`, attr, 'N0324');
            }
          } else {
            if (args.length !== fn.params.length) {
              throw err(`Handler '${fn.name}' expects ${fn.params.length} args, got ${args.length}`, attr, 'N0323');
            }
            for (let i = 0; i < args.length; i++) {
              const at = checkExpr(args[i], uiLocals);
              if (at !== fn.params[i].varType) {
                throw err(`Handler arg ${i + 1} expects ${fn.params[i].varType}, got ${at}`, attr, 'N0324');
              }
            }
          }
        }
      }
      for (const child of node.children) {
        walkUi(child, uiLocals, insideFor, forDeps);
      }
    }
  };

  for (const root of expandedView) {
    walkUi(root, new Map(), false, null);
  }

  const styleRefs = (program.styles || []).map((css) => internRawString(css));

  const dataBytes = new Uint8Array(dataOffset);
  let cursor = 0;
  for (const chunk of dataChunks) {
    dataBytes.set(chunk, cursor);
    cursor += chunk.length;
  }

  return {
    states,
    functions,
    externs,
    styleRefs,
    structs,
    enums,
    invariants,
    persists,
    migrations,
    tests,
    agentActions,
    budget: program.budget || null,
    historyLimit: program.historyLimit || 0,
    widget: program.widget || null,
    fnLocalsMap,
    fnReadStates,
    fnMutatedStates,
    view: expandedView,
    slots,
    warnings,
    stateToSlots,
    dataBytes,
    LIST_MUTATORS
  };
}
