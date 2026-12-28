import { NumanError } from './lexer.mjs';
import { isListType, listElemType, isMapType, mapTypes, isOptionType, optionInnerType, isResultType, resultTypes, isFnType, parseFnType } from './types.mjs';
import {
  emitAllocBody, emitStrConcatBody, emitStrEqBody,
  emitListNewBody, emitListPushBody, emitListRemoveBody,
  emitBoundsCheckBody, emitHashI32Body, emitHashStrBody,
  emitMapFindBody, emitMapNewBody, emitMapClearBody, emitMapSetBody
} from './codegen/memory.mjs';
import {
  emitGcCopyStrBody, emitGcCopyStructBody, emitGcCopyListBody,
  emitGcCopyMapBody, emitGcRunBody
} from './codegen/gc.mjs';
import {
  MAGIC, VERSION, SEC, TYPE, OP, CMD,
  wasmType, encodeULEB128, encodeSLEB128, encodeF64, encodeString, makeSection, makeBody, align8
} from './codegen/encoding.mjs';
import { buildWasmImports } from './codegen/imports.mjs';
import { createExprEmitter } from './codegen/expr.mjs';
import { createStmtEmitter } from './codegen/stmt.mjs';
import { createDomEmitter } from './codegen/dom.mjs';

/**
 * Emits a valid WebAssembly binary (.wasm) from an analyzed Volt program.
 * Includes:
 *   - Bounds checking & div-by-zero checks with line info (numan_panic)
 *   - Compile-time invariants checked at end of every event
 *   - Two-semispace precise copying GC between events
 *   - Transactional state snapshot/restore helpers
 * @param {ReturnType<import('./analyzer.mjs').analyze>} ir
 * @returns {Uint8Array}
 */
export function emitWasm(ir) {
  const { imports, externFnIndex } = buildWasmImports(ir);

  const typeList = [];
  const typeKeyMap = new Map();
  const internType = (params, results) => {
    const key = `${params.join(',')}->${results.join(',')}`;
    if (typeKeyMap.has(key)) return typeKeyMap.get(key);
    const idx = typeList.length;
    typeList.push({ params, results });
    typeKeyMap.set(key, idx);
    return idx;
  };

  for (const imp of imports) {
    imp.typeIdx = internType(imp.params, imp.results);
  }

  // Memory layout:
  // [0 .. dataLen)              static strings & data
  // [saveBufOffset .. +saveSz)  fixed globals snapshot buffer (no heap alloc needed!)
  // [heapBase .. +semiSize)     semispace 0
  // [heapBase+semiSize ..)      semispace 1
  const saveBufOffset = Math.max(16, align8(ir.dataBytes.length));
  const saveBufSize = align8(Math.max(16, ir.states.size * 8));
  const previewBufOffset = saveBufOffset + saveBufSize;
  const previewBufSize = align8(Math.max(16, (ir.states.size + 1) * 8));
  const cmdBufOffset = previewBufOffset + previewBufSize;
  const cmdBufSize = 4096;
  const heapBase = cmdBufOffset + cmdBufSize;
  const SEMI_SIZE_INIT = 32768; // 32 KB per semispace (64 KB initial heap, grows if needed)

  // Globals layout
  const stateList = Array.from(ir.states.values());
  const heapPtrGlobalIdx = stateList.length;
  const scratchPtrGlobalIdx = stateList.length + 1;
  const fromBaseGlobalIdx = stateList.length + 2;
  const semiSizeGlobalIdx = stateList.length + 3;
  const scratchIdxGlobalIdx = stateList.length + 4;
  const scratchLenGlobalIdx = stateList.length + 5;
  const inPreviewGlobalIdx = stateList.length + 6;
  const previewFailedGlobalIdx = stateList.length + 7;
  const cmdPtrGlobalIdx = stateList.length + 8;
  const cmdModeGlobalIdx = stateList.length + 9;

  // Typed shadow-root globals for intra-event GC safepoints in loops
  const hasLoopStmt = (stmts) => {
    if (!Array.isArray(stmts)) return false;
    for (const s of stmts) {
      if (s.kind === 'While' || s.kind === 'ForStmt') return true;
      if (hasLoopStmt(s.thenBranch) || hasLoopStmt(s.elseBranch) || hasLoopStmt(s.body)) return true;
    }
    return false;
  };
  const gcSafepointRoots = [];
  const safepointGlobalByFnLocal = new Map();
  let nextSafepointGlobalIdx = stateList.length + 10;
  for (const [fnName, fn] of ir.functions.entries()) {
    if (!hasLoopStmt(fn.body)) continue;
    const fLocals = ir.fnLocalsMap.get(fnName);
    if (!fLocals) continue;
    for (const l of fLocals.values()) {
      if (l.varType === 'str' || ir.structs.has(l.varType) || isListType(l.varType) || isMapType(l.varType)) {
        const gIdx = nextSafepointGlobalIdx++;
        gcSafepointRoots.push({ varType: l.varType, globalIdx: gIdx });
        safepointGlobalByFnLocal.set(`${fnName}:${l.idx}`, gIdx);
      }
    }
  }

  const numImports = imports.length;
  const structNames = Array.from(ir.structs.keys());

  // Runtime function indices
  let nextFn = numImports;
  const FN_ALLOC = nextFn++;
  const FN_STR_CONCAT = nextFn++;
  const FN_STR_EQ = nextFn++;
  const FN_LIST_NEW = nextFn++;
  const FN_LIST_PUSH4 = nextFn++;
  const FN_LIST_PUSH8 = nextFn++;
  const FN_LIST_REM4 = nextFn++;
  const FN_LIST_REM8 = nextFn++;
  const FN_BOUNDS_CHECK = nextFn++;
  const FN_GC_COPY_STR = nextFn++;

  // Detect whether program actually uses Map<K, V> to tree-shake Map runtime helpers
  const usesMaps = (() => {
    for (const st of stateList) {
      if (isMapType(st.varType)) return true;
    }
    const scanNode = (node) => {
      if (!node || typeof node !== 'object') return false;
      if (node.kind === 'MapLit') return true;
      if (typeof node.varType === 'string' && isMapType(node.varType)) return true;
      if (typeof node.objectType === 'string' && isMapType(node.objectType)) return true;
      for (const v of Object.values(node)) {
        if (Array.isArray(v)) {
          for (const it of v) if (scanNode(it)) return true;
        } else if (v && typeof v === 'object') {
          if (scanNode(v)) return true;
        }
      }
      return false;
    };
    for (const fn of ir.functions.values()) {
      if (fn.params.some((p) => isMapType(p.varType))) return true;
      if (scanNode(fn.body)) return true;
    }
    for (const t of ir.tests || []) {
      if (scanNode(t.body)) return true;
    }
    return false;
  })();

  const FN_MAP_FIND_I32 = usesMaps ? nextFn++ : -1;
  const FN_MAP_FIND_STR = usesMaps ? nextFn++ : -1;
  const FN_HASH_I32 = usesMaps ? nextFn++ : -1;
  const FN_HASH_STR = usesMaps ? nextFn++ : -1;
  const FN_MAP_NEW = usesMaps ? nextFn++ : -1;
  const FN_MAP_CLEAR = usesMaps ? nextFn++ : -1;
  const FN_MAP_SET_I32_4 = usesMaps ? nextFn++ : -1;
  const FN_MAP_SET_I32_8 = usesMaps ? nextFn++ : -1;
  const FN_MAP_SET_STR_4 = usesMaps ? nextFn++ : -1;
  const FN_MAP_SET_STR_8 = usesMaps ? nextFn++ : -1;

  const gcCopyStructFnIndex = new Map();
  for (const sName of structNames) {
    gcCopyStructFnIndex.set(sName, nextFn++);
  }

  // Collect all distinct List<T> types (including Map key/val lists) for GC copy helpers
  const gcListTypes = [];
  const gcListFnIndex = new Map();
  const registerListGc = (lType) => {
    if (!gcListFnIndex.has(lType)) {
      gcListTypes.push(lType);
      gcListFnIndex.set(lType, nextFn++);
      const elemT = listElemType(lType);
      if (isListType(elemT)) registerListGc(elemT);
    }
  };
  for (const st of stateList) {
    if (isListType(st.varType)) registerListGc(st.varType);
    if (isMapType(st.varType)) {
      const [, vT] = mapTypes(st.varType);
      if (isListType(vT)) registerListGc(vT);
    }
  }
  for (const r of gcSafepointRoots) {
    if (isListType(r.varType)) registerListGc(r.varType);
  }
  for (const stDef of ir.structs.values()) {
    for (const f of stDef.fields.values()) {
      if (isListType(f.varType)) registerListGc(f.varType);
    }
  }
  const gcMapTypes = [];
  const gcMapFnIndex = new Map();
  for (const st of stateList) {
    if (isMapType(st.varType) && !gcMapFnIndex.has(st.varType)) {
      gcMapTypes.push(st.varType);
      gcMapFnIndex.set(st.varType, nextFn++);
    }
  }

  const FN_GC_RUN = nextFn++;
  const FN_CHECK_INVARIANTS = nextFn++;
  const FN_SAVE_GLOBALS = nextFn++;
  const FN_RESTORE_GLOBALS = nextFn++;
  const FN_SYNC_ALL = nextFn++;
  const FN_GET_HEAP_PTR = nextFn++;
  const FN_SET_HEAP_PTR = nextFn++;
  const FN_GET_HEAP_BASE = nextFn++;
  const FN_GET_FROM_BASE = nextFn++;
  const FN_SET_FROM_BASE = nextFn++;
  const FN_GET_GLOBALS_BUF = nextFn++;
  const FN_GET_GLOBALS_SIZE = nextFn++;
  const FN_GET_HISTORY_LIMIT = nextFn++;
  const FN_GET_CMD_BUF = nextFn++;
  const FN_GET_CMD_LEN = nextFn++;
  const FN_RESET_CMD_BUF = nextFn++;
  const FN_SET_CMD_MODE = nextFn++;
  const FN_GET_SEMI_SIZE = nextFn++;

  const syncSlotBase = nextFn;
  const syncSlotFnIndex = (slotId) => syncSlotBase + slotId;
  nextFn += ir.slots.length;

  const userFnNames = Array.from(ir.functions.keys());
  const userFnIndex = new Map();
  const tableSlotMap = new Map();
  for (let i = 0; i < userFnNames.length; i++) {
    const name = userFnNames[i];
    userFnIndex.set(name, nextFn++);
    tableSlotMap.set(name, i);
  }
  const usesIndirectCalls = (() => {
    const scan = (node) => {
      if (!node || typeof node !== 'object') return false;
      if (node.isIndirectCall || node.isFnRef || node.synthesizedFnName) return true;
      if (typeof node.varType === 'string' && isFnType(node.varType)) return true;
      for (const v of Object.values(node)) {
        if (Array.isArray(v)) {
          for (const it of v) if (scan(it)) return true;
        } else if (v && typeof v === 'object') {
          if (scan(v)) return true;
        }
      }
      return false;
    };
    for (const fn of ir.functions.values()) {
      if (fn.params.some((p) => isFnType(p.varType)) || isFnType(fn.returnType)) return true;
      if (scan(fn.body)) return true;
    }
    return false;
  })();
  const testBaseIdx = nextFn;
  nextFn += (ir.tests || []).length;
  const initFnIndex = nextFn++;

  const voidTypeIdx = internType([], []);
  const i32ToI32TypeIdx = internType([TYPE.I32], [TYPE.I32]);
  const i32ToVoidTypeIdx = internType([TYPE.I32], []);
  const voidToI32TypeIdx = internType([], [TYPE.I32]);

  const definedFnTypeIndices = [
    i32ToI32TypeIdx,                              // FN_ALLOC
    internType([TYPE.I32, TYPE.I32], [TYPE.I32]), // FN_STR_CONCAT
    internType([TYPE.I32, TYPE.I32], [TYPE.I32]), // FN_STR_EQ
    internType([TYPE.I32, TYPE.I32], [TYPE.I32]), // FN_LIST_NEW
    internType([TYPE.I32, TYPE.I32], []),         // FN_LIST_PUSH4
    internType([TYPE.I32, TYPE.F64], []),         // FN_LIST_PUSH8
    internType([TYPE.I32, TYPE.I32], []),         // FN_LIST_REM4
    internType([TYPE.I32, TYPE.I32], []),         // FN_LIST_REM8
    internType([TYPE.I32, TYPE.I32, TYPE.I32], []), // FN_BOUNDS_CHECK(idx, len, line)
    i32ToI32TypeIdx                               // FN_GC_COPY_STR
  ];
  if (usesMaps) {
    definedFnTypeIndices.push(
      internType([TYPE.I32, TYPE.I32], [TYPE.I32]),   // FN_MAP_FIND_I32
      internType([TYPE.I32, TYPE.I32], [TYPE.I32]),   // FN_MAP_FIND_STR
      i32ToI32TypeIdx,                                // FN_HASH_I32
      i32ToI32TypeIdx,                                // FN_HASH_STR
      i32ToI32TypeIdx,                                // FN_MAP_NEW
      i32ToVoidTypeIdx,                               // FN_MAP_CLEAR
      internType([TYPE.I32, TYPE.I32, TYPE.I32], []), // FN_MAP_SET_I32_4
      internType([TYPE.I32, TYPE.I32, TYPE.F64], []), // FN_MAP_SET_I32_8
      internType([TYPE.I32, TYPE.I32, TYPE.I32], []), // FN_MAP_SET_STR_4
      internType([TYPE.I32, TYPE.I32, TYPE.F64], [])  // FN_MAP_SET_STR_8
    );
  }

  for (let i = 0; i < structNames.length; i++) definedFnTypeIndices.push(i32ToI32TypeIdx);
  for (let i = 0; i < gcListTypes.length; i++) definedFnTypeIndices.push(i32ToI32TypeIdx);
  for (let i = 0; i < gcMapTypes.length; i++) definedFnTypeIndices.push(i32ToI32TypeIdx);

  definedFnTypeIndices.push(
    voidToI32TypeIdx, // FN_GC_RUN -> liveBytes
    voidTypeIdx,      // FN_CHECK_INVARIANTS
    voidTypeIdx,      // FN_SAVE_GLOBALS
    voidTypeIdx,      // FN_RESTORE_GLOBALS
    voidTypeIdx,      // FN_SYNC_ALL
    voidToI32TypeIdx, // FN_GET_HEAP_PTR
    i32ToVoidTypeIdx, // FN_SET_HEAP_PTR
    voidToI32TypeIdx, // FN_GET_HEAP_BASE
    voidToI32TypeIdx, // FN_GET_FROM_BASE
    i32ToVoidTypeIdx, // FN_SET_FROM_BASE
    voidToI32TypeIdx, // FN_GET_GLOBALS_BUF
    voidToI32TypeIdx, // FN_GET_GLOBALS_SIZE
    voidToI32TypeIdx, // FN_GET_HISTORY_LIMIT
    voidToI32TypeIdx, // FN_GET_CMD_BUF
    voidToI32TypeIdx, // FN_GET_CMD_LEN
    voidTypeIdx,      // FN_RESET_CMD_BUF
    i32ToVoidTypeIdx, // FN_SET_CMD_MODE
    voidToI32TypeIdx  // FN_GET_SEMI_SIZE
  );

  for (let i = 0; i < ir.slots.length; i++) definedFnTypeIndices.push(voidTypeIdx);
  for (const name of userFnNames) {
    const fn = ir.functions.get(name);
    const params = fn.params.map((p) => wasmType(p.varType));
    const results = fn.returnType === 'void' ? [] : [wasmType(fn.returnType)];
    definedFnTypeIndices.push(internType(params, results));
  }
  for (let i = 0; i < (ir.tests || []).length; i++) definedFnTypeIndices.push(voidTypeIdx);
  definedFnTypeIndices.push(i32ToVoidTypeIdx); // initFn

  const emitExpr = createExprEmitter({
    ir, stateList, previewBufOffset, previewFailedGlobalIdx, inPreviewGlobalIdx,
    heapPtrGlobalIdx, fromBaseGlobalIdx,
    scratchPtrGlobalIdx, scratchIdxGlobalIdx, scratchLenGlobalIdx,
    FN_ALLOC, FN_STR_CONCAT, FN_STR_EQ, FN_LIST_NEW, FN_LIST_PUSH4, FN_LIST_PUSH8,
    FN_BOUNDS_CHECK, FN_MAP_FIND_I32, FN_MAP_FIND_STR, FN_CHECK_INVARIANTS,
    userFnIndex, externFnIndex, tableSlotMap, internType
  });

  const collectDirtySlots = (fnName, stmts, locals) => {
    const dirty = new Set();
    const mutated = ir.fnMutatedStates.get(fnName) || new Set();
    for (const sName of mutated) {
      for (const id of ir.stateToSlots.get(sName) || []) dirty.add(id);
    }
    return { dirtySlots: Array.from(dirty), hasMutations: mutated.size > 0, mutatedStates: mutated };
  };

  const emitFlushSlots = (dirtySlots, hasMutations, mutatedStates, out) => {
    if (hasMutations && ir.invariants.length > 0) {
      out.push(OP.CALL, ...encodeULEB128(FN_CHECK_INVARIANTS));
    }
    if ((hasMutations && (ir.persists || []).length > 0) || dirtySlots.length > 0) {
      out.push(OP.GLOBAL_GET, ...encodeULEB128(inPreviewGlobalIdx), OP.I32_EQZ, OP.IF, TYPE.VOID);
      if (hasMutations && (ir.persists || []).length > 0) {
        for (const p of ir.persists) {
          if (!mutatedStates.has(p.stateName)) continue;
          if (p.varType === 'i32' || p.varType === 'bool') {
            out.push(OP.I32_CONST, ...encodeSLEB128(p.keyRef.offset), OP.I32_CONST, ...encodeSLEB128(p.keyRef.len));
            out.push(OP.GLOBAL_GET, ...encodeULEB128(p.globalIdx), OP.CALL, 41); // save_persist_i32
          } else if (p.varType === 'str') {
            out.push(OP.I32_CONST, ...encodeSLEB128(p.keyRef.offset), OP.I32_CONST, ...encodeSLEB128(p.keyRef.len));
            out.push(OP.GLOBAL_GET, ...encodeULEB128(p.globalIdx), OP.CALL, 43); // save_persist_str
          }
        }
      }
      for (const slotId of dirtySlots) {
        out.push(OP.CALL, ...encodeULEB128(syncSlotFnIndex(slotId)));
      }
      out.push(OP.END);
    }
  };

  let currentEmitFnName = null;
  const emitSafepoint = (locals, out) => {
    if (!currentEmitFnName) return;
    const activePtrs = [];
    for (const l of locals.values()) {
      if (isOptionType(l.varType) || isResultType(l.varType)) return;
      if (l.varType === 'str' || ir.structs.has(l.varType) || isListType(l.varType) || isMapType(l.varType)) {
        const gIdx = safepointGlobalByFnLocal.get(`${currentEmitFnName}:${l.idx}`);
        if (gIdx === undefined) return;
        activePtrs.push({ localIdx: l.idx, gIdx });
      }
    }
    out.push(
      OP.GLOBAL_GET, ...encodeULEB128(inPreviewGlobalIdx), OP.I32_EQZ,
      OP.GLOBAL_GET, ...encodeULEB128(heapPtrGlobalIdx),
      OP.GLOBAL_GET, ...encodeULEB128(fromBaseGlobalIdx),
      OP.I32_SUB,
      OP.GLOBAL_GET, ...encodeULEB128(semiSizeGlobalIdx),
      OP.I32_CONST, 1, OP.I32_SHR_U,
      OP.I32_GE_S,
      OP.I32_AND,
      OP.IF, TYPE.VOID
    );
    for (const p of activePtrs) {
      out.push(OP.LOCAL_GET, ...encodeULEB128(p.localIdx), OP.GLOBAL_SET, ...encodeULEB128(p.gIdx));
    }
    out.push(OP.CALL, ...encodeULEB128(FN_GC_RUN), OP.DROP);
    for (const p of activePtrs) {
      out.push(OP.GLOBAL_GET, ...encodeULEB128(p.gIdx), OP.LOCAL_SET, ...encodeULEB128(p.localIdx));
      out.push(OP.I32_CONST, 0, OP.GLOBAL_SET, ...encodeULEB128(p.gIdx));
    }
    out.push(OP.END);
  };

  const emitStmts = createStmtEmitter({
    ir, stateList, cmdPtrGlobalIdx, cmdModeGlobalIdx, inPreviewGlobalIdx,
    scratchPtrGlobalIdx, scratchIdxGlobalIdx, scratchLenGlobalIdx,
    FN_ALLOC, FN_LIST_PUSH4, FN_LIST_PUSH8, FN_LIST_REM4, FN_LIST_REM8,
    FN_BOUNDS_CHECK, FN_MAP_CLEAR, FN_MAP_SET_I32_4, FN_MAP_SET_I32_8,
    FN_MAP_SET_STR_4, FN_MAP_SET_STR_8,
    userFnIndex, externFnIndex, syncSlotFnIndex, emitExpr, emitFlushSlots, emitSafepoint
  });

  const emitUiNode = createDomEmitter({ ir, userFnIndex, syncSlotFnIndex, emitExpr });

  const codeBodies = [];

  // Runtime 0..9: allocator, strings, lists, bounds check, GC copy str
  codeBodies.push(emitAllocBody({ heapPtrGlobalIdx, fromBaseGlobalIdx, memoryBudget: ir.budget?.memory }));
  codeBodies.push(emitStrConcatBody(FN_ALLOC));
  codeBodies.push(emitStrEqBody());
  codeBodies.push(emitListNewBody(FN_ALLOC));
  codeBodies.push(emitListPushBody(FN_ALLOC, false));
  codeBodies.push(emitListPushBody(FN_ALLOC, true));
  codeBodies.push(emitListRemoveBody(false));
  codeBodies.push(emitListRemoveBody(true));
  codeBodies.push(emitBoundsCheckBody());
  codeBodies.push(emitGcCopyStrBody({ heapBase, FN_ALLOC }));

  const gcCopyFnForType = (numanType) => {
    if (numanType === 'str') return FN_GC_COPY_STR;
    if (ir.structs.has(numanType)) return gcCopyStructFnIndex.get(numanType) ?? null;
    if (isListType(numanType)) return gcListFnIndex.get(numanType) ?? null;
    if (isMapType(numanType)) return gcMapFnIndex.get(numanType) ?? null;
    return null;
  };

  // Gated open-addressing hash-table Map runtime helpers
  if (usesMaps) {
    codeBodies.push(emitMapFindBody(false, FN_HASH_I32, FN_STR_EQ));
    codeBodies.push(emitMapFindBody(true, FN_HASH_STR, FN_STR_EQ));
    codeBodies.push(emitHashI32Body());
    codeBodies.push(emitHashStrBody());
    codeBodies.push(emitMapNewBody(FN_ALLOC));
    codeBodies.push(emitMapClearBody());
    codeBodies.push(emitMapSetBody({ FN_ALLOC, hashFn: FN_HASH_I32, findFn: FN_MAP_FIND_I32, isF64Val: false }));
    codeBodies.push(emitMapSetBody({ FN_ALLOC, hashFn: FN_HASH_I32, findFn: FN_MAP_FIND_I32, isF64Val: true }));
    codeBodies.push(emitMapSetBody({ FN_ALLOC, hashFn: FN_HASH_STR, findFn: FN_MAP_FIND_STR, isF64Val: false }));
    codeBodies.push(emitMapSetBody({ FN_ALLOC, hashFn: FN_HASH_STR, findFn: FN_MAP_FIND_STR, isF64Val: true }));
  }

  // Precise copying GC helpers for structs, lists, maps, and FN_GC_RUN
  for (const sName of structNames) {
    codeBodies.push(emitGcCopyStructBody({ stDef: ir.structs.get(sName), heapBase, FN_ALLOC, gcCopyFnForType }));
  }
  for (const lType of gcListTypes) {
    const elemT = listElemType(lType);
    codeBodies.push(emitGcCopyListBody({ elemT, heapBase, FN_ALLOC, copyElemFn: gcCopyFnForType(elemT) }));
  }
  for (const mType of gcMapTypes) {
    const [kT, vT] = mapTypes(mType);
    codeBodies.push(emitGcCopyMapBody({
      isF64Val: vT === 'f64',
      heapBase,
      FN_ALLOC,
      copyKeyFn: gcCopyFnForType(kT),
      copyValFn: gcCopyFnForType(vT)
    }));
  }
  codeBodies.push(emitGcRunBody({ heapBase, heapPtrGlobalIdx, fromBaseGlobalIdx, semiSizeGlobalIdx, stateList: [...stateList, ...gcSafepointRoots], gcCopyFnForType }));

  // Runtime: FN_CHECK_INVARIANTS()
  {
    const code = [];
    const empty = new Map();
    for (const inv of ir.invariants) {
      emitExpr(inv.expr, empty, code);
      code.push(OP.I32_EQZ);
      code.push(OP.IF, TYPE.VOID);
        code.push(OP.GLOBAL_GET, ...encodeULEB128(inPreviewGlobalIdx), OP.IF, TYPE.VOID);
          code.push(OP.I32_CONST, 1, OP.GLOBAL_SET, ...encodeULEB128(previewFailedGlobalIdx));
        code.push(OP.ELSE);
          code.push(OP.I32_CONST, 3); // code 3 = invariant violation
          code.push(OP.I32_CONST, ...encodeSLEB128(inv.line));
          code.push(OP.I32_CONST, ...encodeSLEB128(inv.id));
          code.push(OP.I32_CONST, ...encodeSLEB128(inv.msgRef.offset));
          code.push(OP.CALL, 27); // numan_panic
          code.push(OP.UNREACHABLE);
        code.push(OP.END);
      code.push(OP.END);
    }
    codeBodies.push(makeBody([], code));
  }

  // Runtime: FN_SAVE_GLOBALS()
  {
    const code = [];
    for (let i = 0; i < stateList.length; i++) {
      const st = stateList[i];
      code.push(OP.I32_CONST, ...encodeSLEB128(saveBufOffset + i * 8));
      code.push(OP.GLOBAL_GET, ...encodeULEB128(st.globalIdx));
      if (st.varType === 'f64') code.push(OP.F64_STORE, 0x03, 0x00);
      else code.push(OP.I32_STORE, 0x02, 0x00);
    }
    codeBodies.push(makeBody([], code));
  }

  // Runtime: FN_RESTORE_GLOBALS()
  {
    const code = [];
    for (let i = 0; i < stateList.length; i++) {
      const st = stateList[i];
      code.push(OP.I32_CONST, ...encodeSLEB128(saveBufOffset + i * 8));
      if (st.varType === 'f64') code.push(OP.F64_LOAD, 0x03, 0x00);
      else code.push(OP.I32_LOAD, 0x02, 0x00);
      code.push(OP.GLOBAL_SET, ...encodeULEB128(st.globalIdx));
    }
    codeBodies.push(makeBody([], code));
  }

  // Runtime: FN_SYNC_ALL()
  {
    const code = [];
    for (let i = 0; i < ir.slots.length; i++) {
      code.push(OP.CALL, ...encodeULEB128(syncSlotFnIndex(i)));
    }
    codeBodies.push(makeBody([], code));
  }

  // Runtime getters/setters for bridge
  codeBodies.push(makeBody([], [OP.GLOBAL_GET, ...encodeULEB128(heapPtrGlobalIdx)]));
  codeBodies.push(makeBody([], [OP.LOCAL_GET, 0, OP.GLOBAL_SET, ...encodeULEB128(heapPtrGlobalIdx)]));
  codeBodies.push(makeBody([], [OP.I32_CONST, ...encodeSLEB128(heapBase)]));
  codeBodies.push(makeBody([], [OP.GLOBAL_GET, ...encodeULEB128(fromBaseGlobalIdx)]));
  codeBodies.push(makeBody([], [OP.LOCAL_GET, 0, OP.GLOBAL_SET, ...encodeULEB128(fromBaseGlobalIdx)]));
  codeBodies.push(makeBody([], [OP.I32_CONST, ...encodeSLEB128(saveBufOffset)]));
  codeBodies.push(makeBody([], [OP.I32_CONST, ...encodeSLEB128(saveBufSize)]));
  codeBodies.push(makeBody([], [OP.I32_CONST, ...encodeSLEB128(ir.historyLimit)]));
  codeBodies.push(makeBody([], [OP.I32_CONST, ...encodeSLEB128(cmdBufOffset)]));
  codeBodies.push(makeBody([], [OP.GLOBAL_GET, ...encodeULEB128(cmdPtrGlobalIdx)]));
  codeBodies.push(makeBody([], [OP.I32_CONST, 0, OP.GLOBAL_SET, ...encodeULEB128(cmdPtrGlobalIdx)]));
  codeBodies.push(makeBody([], [OP.LOCAL_GET, 0, OP.GLOBAL_SET, ...encodeULEB128(cmdModeGlobalIdx)]));
  codeBodies.push(makeBody([], [OP.GLOBAL_GET, ...encodeULEB128(semiSizeGlobalIdx)]));

  // A. Emit __sync_slot_<i>() bodies
  const emptyLocals = new Map();
  for (const slot of ir.slots) {
    if (slot.kind === 'for') {
      const n = slot.node;
      const isF64 = n.elemType === 'f64';
      const extraTypes = [TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32, wasmType(n.elemType)];
      const maxNeed = Math.max(n.maxDepth, 32);
      for (let d = 5; d <= maxNeed; d++) extraTypes.push(TYPE.I32);

      const code = n.keyExpr
        ? [OP.I32_CONST, ...encodeSLEB128(slot.id), OP.CALL, 37] // begin_keyed_for
        : [OP.I32_CONST, ...encodeSLEB128(slot.id), OP.CALL, 14, OP.LOCAL_SET, 0]; // clear_for_slot
      emitExpr(n.listExpr, emptyLocals, code);
      code.push(OP.LOCAL_TEE, 3);
      code.push(OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 2);
      code.push(OP.I32_CONST, 0, OP.LOCAL_SET, 1);
      code.push(OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID);
      code.push(OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.I32_GE_S, OP.BR_IF, 1);
      code.push(OP.LOCAL_GET, 3, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
      code.push(OP.LOCAL_GET, 1, OP.I32_CONST, isF64 ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
      code.push(isF64 ? OP.F64_LOAD : OP.I32_LOAD, isF64 ? 0x03 : 0x02, 0x00);
      code.push(OP.LOCAL_SET, 4);

      if (n.keyExpr) {
        code.push(OP.I32_CONST, ...encodeSLEB128(slot.id));
        emitExpr(n.keyExpr, n.loopLocals, code);
        code.push(OP.I32_CONST, n.keyType === 'str' ? 1 : 0);
        code.push(OP.CALL, 38); // enter_keyed_row -> rowElId or -1
        code.push(OP.LOCAL_TEE, 0);
        code.push(OP.I32_CONST, 0, OP.I32_GE_S);
        code.push(OP.IF, TYPE.VOID);
        for (const child of n.children) {
          emitUiNode(child, 0, 5, n.loopLocals, code, true);
        }
        code.push(OP.END);
      } else {
        for (const child of n.children) {
          emitUiNode(child, 0, 5, n.loopLocals, code, true);
        }
      }

      code.push(OP.LOCAL_GET, 1, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 1);
      code.push(OP.BR, 0, OP.END, OP.END);
      if (n.keyExpr) {
        code.push(OP.I32_CONST, ...encodeSLEB128(slot.id), OP.CALL, 39); // end_keyed_for
      }
      codeBodies.push(makeBody(extraTypes, code));
      continue;
    }

    const isF64 = slot.kind !== 'if' && slot.kind !== 'attr' && slot.exprType === 'f64';
    const cmdOp = slot.kind === 'if'
      ? CMD.SET_IF
      : slot.kind === 'attr'
        ? (slot.exprType === 'str' ? CMD.SET_ATTR_STR : CMD.SET_ATTR_I32)
        : (isF64 ? CMD.SET_TEXT_F64 : slot.exprType === 'str' ? CMD.SET_TEXT_STR : CMD.SET_TEXT_I32);
    const valType = isF64 ? TYPE.F64 : TYPE.I32;
    const code = [];
    emitExpr(slot.expr, emptyLocals, code);
    code.push(OP.LOCAL_SET, 0);
    code.push(
      OP.GLOBAL_GET, ...encodeULEB128(cmdModeGlobalIdx),
      OP.GLOBAL_GET, ...encodeULEB128(cmdPtrGlobalIdx), OP.I32_CONST, ...encodeSLEB128(4080), OP.I32_LT_S,
      OP.I32_AND,
      OP.IF, TYPE.VOID
    );
      // Write binary DOM command to linear memory buffer (I3): [op:u8][slotId:i32][val:i32|f64]
      code.push(OP.I32_CONST, ...encodeSLEB128(cmdBufOffset), OP.GLOBAL_GET, ...encodeULEB128(cmdPtrGlobalIdx), OP.I32_ADD);
      code.push(OP.LOCAL_TEE, 1);
      code.push(OP.I32_CONST, ...encodeSLEB128(cmdOp), OP.I32_STORE8, 0x00, 0x00);
      code.push(OP.LOCAL_GET, 1, OP.I32_CONST, 1, OP.I32_ADD);
      code.push(OP.I32_CONST, ...encodeSLEB128(slot.id), OP.I32_STORE, 0x02, 0x00);
      code.push(OP.LOCAL_GET, 1, OP.I32_CONST, 5, OP.I32_ADD);
      code.push(OP.LOCAL_GET, 0);
      if (isF64) code.push(OP.F64_STORE, 0x03, 0x00);
      else code.push(OP.I32_STORE, 0x02, 0x00);
      code.push(
        OP.GLOBAL_GET, ...encodeULEB128(cmdPtrGlobalIdx),
        OP.I32_CONST, ...encodeSLEB128(isF64 ? 13 : 9),
        OP.I32_ADD,
        OP.GLOBAL_SET, ...encodeULEB128(cmdPtrGlobalIdx)
      );
    code.push(OP.ELSE);
      code.push(OP.I32_CONST, ...encodeSLEB128(slot.id), OP.LOCAL_GET, 0);
      if (slot.kind === 'if') code.push(OP.CALL, 8);
      else if (slot.kind === 'attr') code.push(OP.CALL, slot.exprType === 'str' ? 16 : 17);
      else if (isF64) code.push(OP.CALL, 10);
      else if (slot.exprType === 'str') code.push(OP.CALL, 12);
      else code.push(OP.CALL, 5);
    code.push(OP.END);
    codeBodies.push(makeBody([valType, TYPE.I32], code));
  }

  // B. Emit user function bodies (with batched invariant check + reactive sync)
  for (const name of userFnNames) {
    const fn = ir.functions.get(name);
    const locals = ir.fnLocalsMap.get(name);
    const extraLocalTypes = [];
    const sortedLocals = Array.from(locals.values()).sort((a, b) => a.idx - b.idx);
    for (let i = fn.params.length; i < sortedLocals.length; i++) {
      extraLocalTypes.push(wasmType(sortedLocals[i].varType));
    }
    const { dirtySlots, hasMutations, mutatedStates } = collectDirtySlots(name, fn.body, locals);
    const code = [];
    currentEmitFnName = name;
    emitStmts(fn.body, locals, code, dirtySlots, hasMutations, mutatedStates);
    currentEmitFnName = null;
    emitFlushSlots(dirtySlots, hasMutations, mutatedStates, code);
    if (fn.returnType !== 'void') {
      if (fn.returnType === 'f64') code.push(OP.F64_CONST, ...encodeF64(0));
      else code.push(OP.I32_CONST, 0);
    }
    codeBodies.push(makeBody(extraLocalTypes, code));
  }

  // B2. Emit inline `test` blocks
  for (const t of ir.tests || []) {
    const extraLocalTypes = [];
    const sortedLocals = Array.from(t.locals.values()).sort((a, b) => a.idx - b.idx);
    for (let i = 0; i < sortedLocals.length; i++) {
      extraLocalTypes.push(wasmType(sortedLocals[i].varType));
    }
    const code = [];
    emitStmts(t.body, t.locals, code, [], false);
    codeBodies.push(makeBody(extraLocalTypes, code));
  }

  // C. Emit __numan_init(rootEl: i32)
  let maxDepth = 1;
  const measureDepth = (node, d) => {
    if (d > maxDepth) maxDepth = d;
    if (node.kind === 'Element' || node.kind === 'UiIf') {
      for (const c of node.children) measureDepth(c, d + 1);
    }
  };
  for (const r of ir.view) measureDepth(r, 1);

  const initCode = [];
  for (const st of stateList) {
    if (isListType(st.varType)) {
      const elemT = listElemType(st.varType);
      const isF64 = elemT === 'f64';
      const initCap = Math.max(8, st.initItems.length * 2);
      initCode.push(OP.I32_CONST, ...encodeSLEB128(initCap));
      initCode.push(OP.I32_CONST, isF64 ? 8 : 4);
      initCode.push(OP.CALL, ...encodeULEB128(FN_LIST_NEW));
      initCode.push(OP.GLOBAL_SET, ...encodeULEB128(st.globalIdx));
      for (const val of st.initItems) {
        initCode.push(OP.GLOBAL_GET, ...encodeULEB128(st.globalIdx));
        if (val && typeof val === 'object' && val.kind === 'struct') {
          initCode.push(OP.I32_CONST, ...encodeSLEB128(val.structDef.size));
          initCode.push(OP.CALL, ...encodeULEB128(FN_ALLOC));
          initCode.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
          for (const [fName, fVal] of val.fieldVals.entries()) {
            const fDef = val.structDef.fields.get(fName);
            initCode.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
            if (fDef.offset > 0) initCode.push(OP.I32_CONST, ...encodeSLEB128(fDef.offset), OP.I32_ADD);
            if (fDef.varType === 'f64') initCode.push(OP.F64_CONST, ...encodeF64(fVal), OP.F64_STORE, 0x03, 0x00);
            else initCode.push(OP.I32_CONST, ...encodeSLEB128(fVal), OP.I32_STORE, 0x02, 0x00);
          }
          initCode.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
          initCode.push(OP.CALL, ...encodeULEB128(FN_LIST_PUSH4));
        } else if (isF64) {
          initCode.push(OP.F64_CONST, ...encodeF64(val));
          initCode.push(OP.CALL, ...encodeULEB128(FN_LIST_PUSH8));
        } else {
          initCode.push(OP.I32_CONST, ...encodeSLEB128(val));
          initCode.push(OP.CALL, ...encodeULEB128(FN_LIST_PUSH4));
        }
      }
    } else if (isMapType(st.varType)) {
      const [, vT] = mapTypes(st.varType);
      initCode.push(OP.I32_CONST, vT === 'f64' ? 8 : 4, OP.CALL, ...encodeULEB128(FN_MAP_NEW));
      initCode.push(OP.GLOBAL_SET, ...encodeULEB128(st.globalIdx));
    }
  }
  for (const p of ir.persists || []) {
    if (p.varType === 'i32' || p.varType === 'bool') {
      initCode.push(OP.I32_CONST, ...encodeSLEB128(p.keyRef.offset), OP.I32_CONST, ...encodeSLEB128(p.keyRef.len));
      initCode.push(OP.GLOBAL_GET, ...encodeULEB128(p.globalIdx), OP.CALL, 40); // load_persist_i32
      initCode.push(OP.GLOBAL_SET, ...encodeULEB128(p.globalIdx));
    } else if (p.varType === 'str') {
      initCode.push(OP.I32_CONST, ...encodeSLEB128(p.keyRef.offset), OP.I32_CONST, ...encodeSLEB128(p.keyRef.len));
      initCode.push(OP.GLOBAL_GET, ...encodeULEB128(p.globalIdx), OP.CALL, 42); // load_persist_str
      initCode.push(OP.GLOBAL_SET, ...encodeULEB128(p.globalIdx));
    }
    const stateMigrations = (ir.migrations || [])
      .filter((m) => m.stateName === p.stateName)
      .sort((a, b) => a.fromVer - b.fromVer);
    if (stateMigrations.length > 0) {
      initCode.push(OP.I32_CONST, ...encodeSLEB128(p.keyRef.offset), OP.I32_CONST, ...encodeSLEB128(p.keyRef.len));
      initCode.push(OP.I32_CONST, ...encodeSLEB128(p.version), OP.CALL, 49); // get_persist_version
      initCode.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
      for (const m of stateMigrations) {
        initCode.push(
          OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx),
          OP.I32_CONST, ...encodeSLEB128(m.fromVer),
          OP.I32_LE_S,
          OP.IF, TYPE.VOID
        );
        emitStmts(m.body, emptyLocals, initCode);
        if (p.varType === 'i32' || p.varType === 'bool') {
          initCode.push(OP.I32_CONST, ...encodeSLEB128(p.keyRef.offset), OP.I32_CONST, ...encodeSLEB128(p.keyRef.len));
          initCode.push(OP.GLOBAL_GET, ...encodeULEB128(p.globalIdx), OP.CALL, 41); // save_persist_i32
        } else if (p.varType === 'str') {
          initCode.push(OP.I32_CONST, ...encodeSLEB128(p.keyRef.offset), OP.I32_CONST, ...encodeSLEB128(p.keyRef.len));
          initCode.push(OP.GLOBAL_GET, ...encodeULEB128(p.globalIdx), OP.CALL, 43); // save_persist_str
        }
        initCode.push(OP.END);
      }
    }
  }
  for (const sRef of ir.styleRefs || []) {
    initCode.push(OP.I32_CONST, ...encodeSLEB128(sRef.offset));
    initCode.push(OP.I32_CONST, ...encodeSLEB128(sRef.len));
    initCode.push(OP.CALL, 31); // inject_style
  }
  if (ir.invariants.length > 0) {
    initCode.push(OP.CALL, ...encodeULEB128(FN_CHECK_INVARIANTS));
  }
  for (const root of ir.view) {
    emitUiNode(root, 0, 1, emptyLocals, initCode, false);
  }
  const initExtraLocals = Array.from({ length: maxDepth }, () => TYPE.I32);
  codeBodies.push(makeBody(initExtraLocals, initCode));

  const typePayload = [
    ...encodeULEB128(typeList.length),
    ...typeList.flatMap((t) => [
      TYPE.FUNC,
      ...encodeULEB128(t.params.length), ...t.params,
      ...encodeULEB128(t.results.length), ...t.results
    ])
  ];

  const importPayload = [
    ...encodeULEB128(imports.length),
    ...imports.flatMap((imp) => [
      ...encodeString(imp.module || 'env'),
      ...encodeString(imp.name),
      0x00,
      ...encodeULEB128(imp.typeIdx)
    ])
  ];

  const funcPayload = [
    ...encodeULEB128(definedFnTypeIndices.length),
    ...definedFnTypeIndices.flatMap((idx) => encodeULEB128(idx))
  ];

  const memPayload = [1, 0x00, 3]; // 3 pages initial (192 KB) for two semispaces + data, growable

  const globalEntries = stateList.map((st) =>
    st.varType === 'f64'
      ? [TYPE.F64, 0x01, OP.F64_CONST, ...encodeF64(st.initVal), OP.END]
      : [TYPE.I32, 0x01, OP.I32_CONST, ...encodeSLEB128(st.initVal), OP.END]
  );
  globalEntries.push(
    [TYPE.I32, 0x01, OP.I32_CONST, ...encodeSLEB128(heapBase), OP.END],        // __heap_ptr
    [TYPE.I32, 0x01, OP.I32_CONST, 0, OP.END],                                // __scratch_ptr
    [TYPE.I32, 0x01, OP.I32_CONST, ...encodeSLEB128(heapBase), OP.END],        // __from_base
    [TYPE.I32, 0x01, OP.I32_CONST, ...encodeSLEB128(SEMI_SIZE_INIT), OP.END],  // __semi_size
    [TYPE.I32, 0x01, OP.I32_CONST, 0, OP.END],                                // __scratch_idx
    [TYPE.I32, 0x01, OP.I32_CONST, 0, OP.END],                                // __scratch_len
    [TYPE.I32, 0x01, OP.I32_CONST, 0, OP.END],                                // __in_preview
    [TYPE.I32, 0x01, OP.I32_CONST, 0, OP.END],                                // __preview_failed
    [TYPE.I32, 0x01, OP.I32_CONST, 0, OP.END],                                // __cmd_ptr
    [TYPE.I32, 0x01, OP.I32_CONST, 0, OP.END]                                 // __cmd_mode
  );
  for (let i = 0; i < gcSafepointRoots.length; i++) {
    globalEntries.push([TYPE.I32, 0x01, OP.I32_CONST, 0, OP.END]);
  }

  const globalPayload = [
    ...encodeULEB128(globalEntries.length),
    ...globalEntries.flat()
  ];

  const exports = [
    { name: 'memory', kind: 0x02, idx: 0 },
    { name: '__numan_init', kind: 0x00, idx: initFnIndex },
    { name: '__numan_alloc', kind: 0x00, idx: FN_ALLOC },
    { name: '__numan_gc', kind: 0x00, idx: FN_GC_RUN },
    { name: '__numan_check_invariants', kind: 0x00, idx: FN_CHECK_INVARIANTS },
    { name: '__numan_save_globals', kind: 0x00, idx: FN_SAVE_GLOBALS },
    { name: '__numan_restore_globals', kind: 0x00, idx: FN_RESTORE_GLOBALS },
    { name: '__numan_sync_all', kind: 0x00, idx: FN_SYNC_ALL },
    { name: '__numan_get_heap_ptr', kind: 0x00, idx: FN_GET_HEAP_PTR },
    { name: '__numan_set_heap_ptr', kind: 0x00, idx: FN_SET_HEAP_PTR },
    { name: '__numan_get_heap_base', kind: 0x00, idx: FN_GET_HEAP_BASE },
    { name: '__numan_get_from_base', kind: 0x00, idx: FN_GET_FROM_BASE },
    { name: '__numan_set_from_base', kind: 0x00, idx: FN_SET_FROM_BASE },
    { name: '__numan_get_globals_buf', kind: 0x00, idx: FN_GET_GLOBALS_BUF },
    { name: '__numan_get_globals_size', kind: 0x00, idx: FN_GET_GLOBALS_SIZE },
    { name: '__numan_get_history_limit', kind: 0x00, idx: FN_GET_HISTORY_LIMIT },
    { name: '__numan_get_cmd_buf', kind: 0x00, idx: FN_GET_CMD_BUF },
    { name: '__numan_get_cmd_len', kind: 0x00, idx: FN_GET_CMD_LEN },
    { name: '__numan_reset_cmd_buf', kind: 0x00, idx: FN_RESET_CMD_BUF },
    { name: '__numan_set_cmd_mode', kind: 0x00, idx: FN_SET_CMD_MODE },
    { name: '__numan_get_semi_size', kind: 0x00, idx: FN_GET_SEMI_SIZE }
  ];
  for (const name of userFnNames) {
    exports.push({ name, kind: 0x00, idx: userFnIndex.get(name) });
    exports.push({ name: `__fn_${userFnIndex.get(name)}`, kind: 0x00, idx: userFnIndex.get(name) });
  }
  for (let i = 0; i < (ir.tests || []).length; i++) {
    exports.push({ name: `__numan_test_${i}`, kind: 0x00, idx: testBaseIdx + i });
  }

  const exportPayload = [
    ...encodeULEB128(exports.length),
    ...exports.flatMap((e) => [...encodeString(e.name), e.kind, ...encodeULEB128(e.idx)])
  ];

  const codePayload = [
    ...encodeULEB128(codeBodies.length),
    ...codeBodies.flat()
  ];

  const sections = [
    ...MAGIC,
    ...VERSION,
    ...makeSection(SEC.TYPE, typePayload),
    ...makeSection(SEC.IMPORT, importPayload),
    ...makeSection(SEC.FUNCTION, funcPayload)
  ];
  if (usesIndirectCalls && userFnNames.length > 0) {
    const tablePayload = [
      1, // 1 table
      TYPE.FUNCREF,
      0x01, // has max
      ...encodeULEB128(userFnNames.length),
      ...encodeULEB128(userFnNames.length)
    ];
    sections.push(...makeSection(SEC.TABLE, tablePayload));
  }
  sections.push(
    ...makeSection(SEC.MEMORY, memPayload),
    ...makeSection(SEC.GLOBAL, globalPayload),
    ...makeSection(SEC.EXPORT, exportPayload)
  );
  if (usesIndirectCalls && userFnNames.length > 0) {
    const elemPayload = [
      1, // 1 active segment
      0x00, // table 0
      OP.I32_CONST, 0x00, OP.END,
      ...encodeULEB128(userFnNames.length),
      ...userFnNames.flatMap((name) => encodeULEB128(userFnIndex.get(name)))
    ];
    sections.push(...makeSection(SEC.ELEMENT, elemPayload));
  }
  sections.push(...makeSection(SEC.CODE, codePayload));

  if (ir.dataBytes.length > 0) {
    const dataPayload = [
      1, 0x00, OP.I32_CONST, 0x00, OP.END,
      ...encodeULEB128(ir.dataBytes.length),
      ...ir.dataBytes
    ];
    sections.push(...makeSection(SEC.DATA, dataPayload));
  }

  const wasmBytes = new Uint8Array(sections);
  if (ir.budget?.wasm_size && wasmBytes.length > ir.budget.wasm_size) {
    throw new NumanError(
      `Wasm size budget exceeded: ${wasmBytes.length} bytes > ${ir.budget.wasm_size} bytes`,
      0, 1, '', 'N0501'
    );
  }
  return wasmBytes;
}
