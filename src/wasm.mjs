import { VoltError } from './lexer.mjs';
import { isListType, listElemType, isMapType, mapTypes, isOptionType, optionInnerType, isResultType, resultTypes } from './analyzer.mjs';
import {
  MAGIC, VERSION, SEC, TYPE, OP, CMD,
  wasmType, encodeULEB128, encodeSLEB128, encodeF64, encodeString, makeSection, makeBody, align8
} from './codegen/encoding.mjs';
import { buildWasmImports } from './codegen/imports.mjs';

/**
 * Emits a valid WebAssembly binary (.wasm) from an analyzed Volt program.
 * Includes:
 *   - Bounds checking & div-by-zero checks with line info (volt_panic)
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
  const FN_MAP_FIND_I32 = nextFn++;
  const FN_MAP_FIND_STR = nextFn++;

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
      const [kT, vT] = mapTypes(st.varType);
      registerListGc(`List<${kT}>`);
      registerListGc(`List<${vT}>`);
    }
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

  const syncSlotBase = nextFn;
  const syncSlotFnIndex = (slotId) => syncSlotBase + slotId;
  nextFn += ir.slots.length;

  const userFnNames = Array.from(ir.functions.keys());
  const userFnIndex = new Map();
  for (const name of userFnNames) {
    userFnIndex.set(name, nextFn++);
  }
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
    i32ToI32TypeIdx,                              // FN_GC_COPY_STR
    internType([TYPE.I32, TYPE.I32], [TYPE.I32]), // FN_MAP_FIND_I32(mapHdr, key) -> idx|-1
    internType([TYPE.I32, TYPE.I32], [TYPE.I32])  // FN_MAP_FIND_STR(mapHdr, keyPtr) -> idx|-1
  ];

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
    i32ToVoidTypeIdx  // FN_SET_CMD_MODE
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

  const emitExpr = (expr, locals, out) => {
    switch (expr.kind) {
      case 'IntLit':
        out.push(OP.I32_CONST, ...encodeSLEB128(expr.value));
        break;
      case 'FloatLit':
        out.push(OP.F64_CONST, ...encodeF64(expr.value));
        break;
      case 'BoolLit':
        out.push(OP.I32_CONST, ...encodeSLEB128(expr.value ? 1 : 0));
        break;
      case 'StrLit':
        out.push(OP.I32_CONST, ...encodeSLEB128(expr.strRef.offset));
        break;
      case 'MapLit': {
        const [kT, vT] = mapTypes(expr.inferredType);
        out.push(OP.I32_CONST, 8, OP.CALL, ...encodeULEB128(FN_ALLOC));
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        out.push(OP.I32_CONST, 8, OP.I32_CONST, 4, OP.CALL, ...encodeULEB128(FN_LIST_NEW));
        out.push(OP.I32_STORE, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 4, OP.I32_ADD);
        out.push(OP.I32_CONST, 8, OP.I32_CONST, vT === 'f64' ? 8 : 4, OP.CALL, ...encodeULEB128(FN_LIST_NEW));
        out.push(OP.I32_STORE, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        break;
      }
      case 'ListLit': {
        const isF64 = expr.elemType === 'f64';
        const cap = Math.max(8, expr.items.length * 2);
        out.push(OP.I32_CONST, ...encodeSLEB128(cap), OP.I32_CONST, isF64 ? 8 : 4, OP.CALL, ...encodeULEB128(FN_LIST_NEW));
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
        for (const it of expr.items) {
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
          emitExpr(it, locals, out);
          out.push(OP.CALL, ...encodeULEB128(isF64 ? FN_LIST_PUSH8 : FN_LIST_PUSH4));
        }
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        break;
      }
      case 'InterpExpr': {
        emitExpr(expr.expr, locals, out);
        if (expr.innerType === 'i32') out.push(OP.CALL, 32);
        else if (expr.innerType === 'f64') out.push(OP.CALL, 33);
        else if (expr.innerType === 'bool') out.push(OP.CALL, 34);
        break;
      }
      case 'OptionSome':
      case 'ResultOk': {
        out.push(OP.I32_CONST, 16, OP.CALL, ...encodeULEB128(FN_ALLOC));
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 0, OP.I32_STORE, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 8, OP.I32_ADD);
        emitExpr(expr.expr, locals, out);
        const valT = expr.kind === 'OptionSome' ? expr.innerType : expr.okType;
        if (valT === 'f64') out.push(OP.F64_STORE, 0x03, 0x00);
        else out.push(OP.I32_STORE, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        break;
      }
      case 'OptionNone': {
        out.push(OP.I32_CONST, 16, OP.CALL, ...encodeULEB128(FN_ALLOC));
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 1, OP.I32_STORE, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        break;
      }
      case 'ResultErr': {
        out.push(OP.I32_CONST, 16, OP.CALL, ...encodeULEB128(FN_ALLOC));
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 1, OP.I32_STORE, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 8, OP.I32_ADD);
        emitExpr(expr.expr, locals, out);
        if (expr.errType === 'f64') out.push(OP.F64_STORE, 0x03, 0x00);
        else out.push(OP.I32_STORE, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        break;
      }
      case 'IfExpr': {
        emitExpr(expr.cond, locals, out);
        out.push(OP.IF, wasmType(expr.inferredType));
        emitExpr(expr.thenExpr, locals, out);
        out.push(OP.ELSE);
        emitExpr(expr.elseExpr, locals, out);
        out.push(OP.END);
        break;
      }
      case 'MatchExpr': {
        const resT = wasmType(expr.inferredType);
        if (expr.matchKind === 'option' || expr.matchKind === 'result') {
          emitExpr(expr.subject, locals, out);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
          const arm0 = expr.arms.find((a) => a.tag === 0);
          const arm1 = expr.arms.find((a) => a.tag === 1);
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_LOAD, 0x02, 0x00, OP.I32_EQZ);
          out.push(OP.IF, resT);
          if (arm0.bindLocalIdx !== undefined) {
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 8, OP.I32_ADD);
            if (arm0.bindType === 'f64') out.push(OP.F64_LOAD, 0x03, 0x00);
            else out.push(OP.I32_LOAD, 0x02, 0x00);
            out.push(OP.LOCAL_SET, ...encodeULEB128(arm0.bindLocalIdx));
          }
          emitExpr(arm0.body, arm0.armLocals || locals, out);
          out.push(OP.ELSE);
          if (arm1.bindLocalIdx !== undefined) {
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 8, OP.I32_ADD);
            if (arm1.bindType === 'f64') out.push(OP.F64_LOAD, 0x03, 0x00);
            else out.push(OP.I32_LOAD, 0x02, 0x00);
            out.push(OP.LOCAL_SET, ...encodeULEB128(arm1.bindLocalIdx));
          }
          emitExpr(arm1.body, arm1.armLocals || locals, out);
          out.push(OP.END);
          break;
        }
        emitExpr(expr.subject, locals, out);
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
        const arms = expr.arms;
        for (let i = 0; i < arms.length; i++) {
          const arm = arms[i];
          if (i < arms.length - 1) {
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
            out.push(OP.I32_CONST, ...encodeSLEB128(arm.tag));
            out.push(OP.I32_EQ);
            out.push(OP.IF, resT);
            emitExpr(arm.body, locals, out);
            out.push(OP.ELSE);
          } else {
            emitExpr(arm.body, locals, out);
          }
        }
        for (let i = 0; i < arms.length - 1; i++) {
          out.push(OP.END);
        }
        break;
      }
      case 'StructLit': {
        out.push(OP.I32_CONST, ...encodeSLEB128(expr.structDef.size));
        out.push(OP.CALL, ...encodeULEB128(FN_ALLOC));
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
        for (const f of expr.fields) {
          const fDef = expr.structDef.fields.get(f.name);
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
          if (fDef.offset > 0) {
            out.push(OP.I32_CONST, ...encodeSLEB128(fDef.offset), OP.I32_ADD);
          }
          emitExpr(f.value, locals, out);
          if (fDef.varType === 'f64') out.push(OP.F64_STORE, 0x03, 0x00);
          else out.push(OP.I32_STORE, 0x02, 0x00);
        }
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        break;
      }
      case 'FieldAccess': {
        if (expr.isEnumVariant) {
          out.push(OP.I32_CONST, ...encodeSLEB128(expr.enumTag));
          break;
        }
        emitExpr(expr.object, locals, out);
        if (expr.fieldDef.offset > 0) {
          out.push(OP.I32_CONST, ...encodeSLEB128(expr.fieldDef.offset), OP.I32_ADD);
        }
        if (expr.fieldDef.varType === 'f64') out.push(OP.F64_LOAD, 0x03, 0x00);
        else out.push(OP.I32_LOAD, 0x02, 0x00);
        break;
      }
      case 'Var':
        if (locals.has(expr.name)) {
          out.push(OP.LOCAL_GET, ...encodeULEB128(locals.get(expr.name).idx));
        } else {
          out.push(OP.GLOBAL_GET, ...encodeULEB128(ir.states.get(expr.name).globalIdx));
        }
        break;
      case 'PreviewExpr': {
        for (let i = 0; i < stateList.length; i++) {
          const st = stateList[i];
          out.push(OP.I32_CONST, ...encodeSLEB128(previewBufOffset + i * 8));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(st.globalIdx));
          if (st.varType === 'f64') out.push(OP.F64_STORE, 0x03, 0x00);
          else out.push(OP.I32_STORE, 0x02, 0x00);
        }
        out.push(OP.I32_CONST, ...encodeSLEB128(previewBufOffset + stateList.length * 8));
        out.push(OP.GLOBAL_GET, ...encodeULEB128(heapPtrGlobalIdx));
        out.push(OP.I32_STORE, 0x02, 0x00);
        out.push(OP.I32_CONST, 1, OP.GLOBAL_SET, ...encodeULEB128(inPreviewGlobalIdx));
        out.push(OP.I32_CONST, 0, OP.GLOBAL_SET, ...encodeULEB128(previewFailedGlobalIdx));
        for (const a of expr.args) emitExpr(a, locals, out);
        out.push(OP.CALL, ...encodeULEB128(userFnIndex.get(expr.fnName)));
        const targetFn = ir.functions.get(expr.fnName);
        if (targetFn && targetFn.returnType !== 'void') out.push(OP.DROP);
        for (let i = 0; i < stateList.length; i++) {
          const st = stateList[i];
          out.push(OP.I32_CONST, ...encodeSLEB128(previewBufOffset + i * 8));
          if (st.varType === 'f64') out.push(OP.F64_LOAD, 0x03, 0x00);
          else out.push(OP.I32_LOAD, 0x02, 0x00);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(st.globalIdx));
        }
        out.push(OP.I32_CONST, ...encodeSLEB128(previewBufOffset + stateList.length * 8));
        out.push(OP.I32_LOAD, 0x02, 0x00);
        out.push(OP.GLOBAL_SET, ...encodeULEB128(heapPtrGlobalIdx));
        out.push(OP.I32_CONST, 0, OP.GLOBAL_SET, ...encodeULEB128(inPreviewGlobalIdx));
        out.push(OP.GLOBAL_GET, ...encodeULEB128(previewFailedGlobalIdx), OP.I32_EQZ);
        break;
      }
      case 'Call':
        if (expr.name === 'to_f64') {
          emitExpr(expr.args[0], locals, out);
          out.push(OP.F64_CONVERT_I32_S);
        } else if (expr.name === 'to_i32') {
          emitExpr(expr.args[0], locals, out);
          out.push(OP.I32_TRUNC_F64_S);
        } else if (expr.name === 'str_len') {
          emitExpr(expr.args[0], locals, out);
          out.push(OP.I32_LOAD, 0x02, 0x00);
        } else if (expr.name === 'to_str') {
          emitExpr(expr.args[0], locals, out);
          if (expr.argType === 'i32') out.push(OP.CALL, 32);
          else if (expr.argType === 'f64') out.push(OP.CALL, 33);
          else if (expr.argType === 'bool') out.push(OP.CALL, 34);
        } else if (expr.name === 'abs_i32') {
          emitExpr(expr.args[0], locals, out);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx), OP.I32_CONST, 0, OP.I32_LT_S);
          out.push(OP.IF, TYPE.I32);
          out.push(OP.I32_CONST, 0, OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx), OP.I32_SUB);
          out.push(OP.ELSE);
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.END);
        } else if (expr.name === 'abs_f64') {
          emitExpr(expr.args[0], locals, out);
          out.push(OP.F64_ABS);
        } else if (expr.name === 'sqrt_f64') {
          emitExpr(expr.args[0], locals, out);
          out.push(OP.F64_SQRT);
        } else if (expr.name === 'min_i32' || expr.name === 'max_i32') {
          emitExpr(expr.args[0], locals, out);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
          emitExpr(expr.args[1], locals, out);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchLenGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx));
          out.push(expr.name === 'min_i32' ? OP.I32_LT_S : OP.I32_GT_S);
          out.push(OP.IF, TYPE.I32);
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.ELSE);
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx));
          out.push(OP.END);
        } else if (expr.name === 'current_route') {
          out.push(OP.CALL, 47);
        } else if (expr.name === 'can_undo') {
          out.push(OP.CALL, 28);
        } else if (expr.name === 'can_redo') {
          out.push(OP.CALL, 29);
        } else if (expr.isExtern) {
          for (const arg of expr.args) emitExpr(arg, locals, out);
          out.push(OP.CALL, ...encodeULEB128(externFnIndex.get(expr.name)));
        } else {
          for (const arg of expr.args) {
            emitExpr(arg, locals, out);
          }
          out.push(OP.CALL, ...encodeULEB128(userFnIndex.get(expr.name)));
        }
        break;
      case 'Index': {
        const elemT = expr.inferredType;
        emitExpr(expr.object, locals, out);
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx)); // listHdr
        emitExpr(expr.index, locals, out);
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx)); // idx
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        out.push(OP.I32_LOAD, 0x02, 0x00);
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchLenGlobalIdx)); // len
        // Runtime bounds check (D5)
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx));
        out.push(OP.I32_CONST, ...encodeSLEB128(expr.line || 0));
        out.push(OP.CALL, ...encodeULEB128(FN_BOUNDS_CHECK));
        // Load element
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
        out.push(OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
        out.push(OP.I32_CONST, elemT === 'f64' ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
        if (elemT === 'f64') out.push(OP.F64_LOAD, 0x03, 0x00);
        else out.push(OP.I32_LOAD, 0x02, 0x00);
        break;
      }
      case 'MethodCall': {
        if (expr.objectType && isMapType(expr.objectType)) {
          const [kT, vT] = mapTypes(expr.objectType);
          const findFn = kT === 'str' ? FN_MAP_FIND_STR : FN_MAP_FIND_I32;
          if (expr.method === 'len') {
            emitExpr(expr.object, locals, out);
            out.push(OP.I32_LOAD, 0x02, 0x00, OP.I32_LOAD, 0x02, 0x00); // keysList.len
          } else if (expr.method === 'has') {
            emitExpr(expr.object, locals, out);
            emitExpr(expr.args[0], locals, out);
            out.push(OP.CALL, ...encodeULEB128(findFn));
            out.push(OP.I32_CONST, 0, OP.I32_GE_S);
          } else if (expr.method === 'get') {
            emitExpr(expr.object, locals, out);
            out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
            emitExpr(expr.args[0], locals, out);
            out.push(OP.CALL, ...encodeULEB128(findFn));
            out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
            // Allocate Option<V> (16 bytes)
            out.push(OP.I32_CONST, 16, OP.CALL, ...encodeULEB128(FN_ALLOC));
            out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchLenGlobalIdx));
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx), OP.I32_CONST, 0, OP.I32_GE_S);
            out.push(OP.IF, TYPE.VOID);
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx), OP.I32_CONST, 0, OP.I32_STORE, 0x02, 0x00);
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx), OP.I32_CONST, 8, OP.I32_ADD);
              // load valsList.data[idx]
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 4, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
              out.push(OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx), OP.I32_CONST, vT === 'f64' ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
              if (vT === 'f64') out.push(OP.F64_LOAD, 0x03, 0x00, OP.F64_STORE, 0x03, 0x00);
              else out.push(OP.I32_LOAD, 0x02, 0x00, OP.I32_STORE, 0x02, 0x00);
            out.push(OP.ELSE);
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx), OP.I32_CONST, 1, OP.I32_STORE, 0x02, 0x00);
            out.push(OP.END);
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx));
          }
          break;
        }
        if (expr.method === 'len') {
          emitExpr(expr.object, locals, out);
          out.push(OP.I32_LOAD, 0x02, 0x00);
        } else if (expr.method === 'get') {
          const elemT = expr.inferredType;
          emitExpr(expr.object, locals, out);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
          emitExpr(expr.args[0], locals, out);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
          out.push(OP.I32_LOAD, 0x02, 0x00);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchLenGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx));
          out.push(OP.I32_CONST, ...encodeSLEB128(expr.line || 0));
          out.push(OP.CALL, ...encodeULEB128(FN_BOUNDS_CHECK));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
          out.push(OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.I32_CONST, elemT === 'f64' ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
          if (elemT === 'f64') out.push(OP.F64_LOAD, 0x03, 0x00);
          else out.push(OP.I32_LOAD, 0x02, 0x00);
        }
        break;
      }
      case 'Unary':
        if (expr.op === '-') {
          if (expr.inferredType === 'f64') {
            emitExpr(expr.expr, locals, out);
            out.push(OP.F64_NEG);
          } else {
            out.push(OP.I32_CONST, 0);
            emitExpr(expr.expr, locals, out);
            out.push(OP.I32_SUB);
          }
        } else if (expr.op === '!') {
          emitExpr(expr.expr, locals, out);
          out.push(OP.I32_EQZ);
        }
        break;
      case 'Binary': {
        const lt = expr.left.inferredType;
        emitExpr(expr.left, locals, out);
        emitExpr(expr.right, locals, out);
        if (lt === 'str') {
          if (expr.op === '+') {
            out.push(OP.CALL, ...encodeULEB128(FN_STR_CONCAT));
          } else if (expr.op === '==') {
            out.push(OP.CALL, ...encodeULEB128(FN_STR_EQ));
          } else if (expr.op === '!=') {
            out.push(OP.CALL, ...encodeULEB128(FN_STR_EQ), OP.I32_EQZ);
          }
        } else if (lt === 'f64') {
          const f64Map = {
            '+': OP.F64_ADD, '-': OP.F64_SUB, '*': OP.F64_MUL, '/': OP.F64_DIV,
            '==': OP.F64_EQ, '!=': OP.F64_NE, '<': OP.F64_LT, '<=': OP.F64_LE, '>': OP.F64_GT, '>=': OP.F64_GE
          };
          out.push(f64Map[expr.op]);
        } else {
          // Runtime divide-by-zero check (D7)
          if (expr.op === '/' || expr.op === '%') {
            out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx), OP.I32_EQZ);
            out.push(OP.IF, TYPE.VOID);
              out.push(OP.I32_CONST, 2); // code 2 = div by zero
              out.push(OP.I32_CONST, ...encodeSLEB128(expr.line || 0));
              out.push(OP.I32_CONST, 0, OP.I32_CONST, 0);
              out.push(OP.CALL, 27); // volt_panic
              out.push(OP.UNREACHABLE);
            out.push(OP.END);
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          }
          const i32Map = {
            '+': OP.I32_ADD, '-': OP.I32_SUB, '*': OP.I32_MUL, '/': OP.I32_DIV_S, '%': OP.I32_REM_S,
            '==': OP.I32_EQ, '!=': OP.I32_NE, '<': OP.I32_LT_S, '<=': OP.I32_LE_S, '>': OP.I32_GT_S, '>=': OP.I32_GE_S,
            '&&': OP.I32_AND, '||': OP.I32_OR
          };
          out.push(i32Map[expr.op]);
        }
        break;
      }
    }
  };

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

  const emitStmts = (stmts, locals, out, dirtySlots = [], hasMutations = false, mutatedStates = new Set()) => {
    for (const stmt of stmts) {
      if (stmt.kind === 'Let') {
        emitExpr(stmt.expr, locals, out);
        out.push(OP.LOCAL_SET, ...encodeULEB128(locals.get(stmt.name).idx));
      } else if (stmt.kind === 'Assign') {
        emitExpr(stmt.expr, locals, out);
        if (locals.has(stmt.name)) {
          out.push(OP.LOCAL_SET, ...encodeULEB128(locals.get(stmt.name).idx));
        } else {
          const st = ir.states.get(stmt.name);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(st.globalIdx));
        }
      } else if (stmt.kind === 'FieldAssign') {
        const isLocal = locals.has(stmt.objectName);
        if (isLocal) out.push(OP.LOCAL_GET, ...encodeULEB128(locals.get(stmt.objectName).idx));
        else out.push(OP.GLOBAL_GET, ...encodeULEB128(ir.states.get(stmt.objectName).globalIdx));
        if (stmt.fieldDef.offset > 0) {
          out.push(OP.I32_CONST, ...encodeSLEB128(stmt.fieldDef.offset), OP.I32_ADD);
        }
        emitExpr(stmt.expr, locals, out);
        if (stmt.fieldDef.varType === 'f64') out.push(OP.F64_STORE, 0x03, 0x00);
        else out.push(OP.I32_STORE, 0x02, 0x00);
      } else if (stmt.kind === 'IndexFieldAssign') {
        const isLocal = locals.has(stmt.objectName);
        if (isLocal) out.push(OP.LOCAL_GET, ...encodeULEB128(locals.get(stmt.objectName).idx));
        else out.push(OP.GLOBAL_GET, ...encodeULEB128(ir.states.get(stmt.objectName).globalIdx));
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx)); // listHdr
        emitExpr(stmt.index, locals, out);
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx)); // idx
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_LOAD, 0x02, 0x00);
        out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchLenGlobalIdx)); // len
        // Bounds check (D5)
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx));
        out.push(OP.I32_CONST, ...encodeSLEB128(stmt.line || 0));
        out.push(OP.CALL, ...encodeULEB128(FN_BOUNDS_CHECK));
        // Compute structPtr
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
        out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx), OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD);
        out.push(OP.I32_LOAD, 0x02, 0x00);
        if (stmt.fieldDef.offset > 0) {
          out.push(OP.I32_CONST, ...encodeSLEB128(stmt.fieldDef.offset), OP.I32_ADD);
        }
        emitExpr(stmt.expr, locals, out);
        if (stmt.fieldDef.varType === 'f64') out.push(OP.F64_STORE, 0x03, 0x00);
        else out.push(OP.I32_STORE, 0x02, 0x00);
      } else if (stmt.kind === 'MethodStmt') {
        const isLocal = locals.has(stmt.objectName);
        const pushHdr = () => {
          if (isLocal) out.push(OP.LOCAL_GET, ...encodeULEB128(locals.get(stmt.objectName).idx));
          else out.push(OP.GLOBAL_GET, ...encodeULEB128(ir.states.get(stmt.objectName).globalIdx));
        };
        if (isMapType(stmt.objectType)) {
          const [kT, vT] = mapTypes(stmt.objectType);
          const findFn = kT === 'str' ? FN_MAP_FIND_STR : FN_MAP_FIND_I32;
          if (stmt.method === 'clear') {
            pushHdr();
            out.push(OP.I32_LOAD, 0x02, 0x00, OP.I32_CONST, 0, OP.I32_STORE, 0x02, 0x00);
            pushHdr();
            out.push(OP.I32_CONST, 4, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.I32_CONST, 0, OP.I32_STORE, 0x02, 0x00);
          } else if (stmt.method === 'set') {
            pushHdr();
            out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
            emitExpr(stmt.args[0], locals, out);
            out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchLenGlobalIdx));
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx));
            out.push(OP.CALL, ...encodeULEB128(findFn));
            out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
            out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx), OP.I32_CONST, 0, OP.I32_GE_S);
            out.push(OP.IF, TYPE.VOID);
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 4, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
              out.push(OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx), OP.I32_CONST, vT === 'f64' ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
              emitExpr(stmt.args[1], locals, out);
              if (vT === 'f64') out.push(OP.F64_STORE, 0x03, 0x00);
              else out.push(OP.I32_STORE, 0x02, 0x00);
            out.push(OP.ELSE);
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_LOAD, 0x02, 0x00);
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchLenGlobalIdx));
              out.push(OP.CALL, ...encodeULEB128(FN_LIST_PUSH4));
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 4, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
              emitExpr(stmt.args[1], locals, out);
              out.push(OP.CALL, ...encodeULEB128(vT === 'f64' ? FN_LIST_PUSH8 : FN_LIST_PUSH4));
            out.push(OP.END);
          }
          continue;
        }
        const elemT = listElemType(stmt.objectType);
        if (stmt.method === 'push') {
          pushHdr();
          emitExpr(stmt.args[0], locals, out);
          out.push(OP.CALL, ...encodeULEB128(elemT === 'f64' ? FN_LIST_PUSH8 : FN_LIST_PUSH4));
        } else if (stmt.method === 'remove') {
          pushHdr();
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
          emitExpr(stmt.args[0], locals, out);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_LOAD, 0x02, 0x00);
          out.push(OP.I32_CONST, ...encodeSLEB128(stmt.line || 0));
          out.push(OP.CALL, ...encodeULEB128(FN_BOUNDS_CHECK));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.CALL, ...encodeULEB128(elemT === 'f64' ? FN_LIST_REM8 : FN_LIST_REM4));
        } else if (stmt.method === 'clear') {
          pushHdr();
          out.push(OP.I32_CONST, 0, OP.I32_STORE, 0x02, 0x00);
        } else if (stmt.method === 'set') {
          pushHdr();
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
          emitExpr(stmt.args[0], locals, out);
          out.push(OP.GLOBAL_SET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_LOAD, 0x02, 0x00);
          out.push(OP.I32_CONST, ...encodeSLEB128(stmt.line || 0));
          out.push(OP.CALL, ...encodeULEB128(FN_BOUNDS_CHECK));
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
          out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchIdxGlobalIdx));
          out.push(OP.I32_CONST, elemT === 'f64' ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
          emitExpr(stmt.args[1], locals, out);
          if (elemT === 'f64') out.push(OP.F64_STORE, 0x03, 0x00);
          else out.push(OP.I32_STORE, 0x02, 0x00);
        }
      } else if (stmt.kind === 'CallStmt') {
        if (stmt.isNavigate) {
          emitExpr(stmt.args[0], locals, out);
          out.push(OP.CALL, 48);
          for (const slotId of ir.stateToSlots.get('__route__') || []) {
            out.push(OP.CALL, ...encodeULEB128(syncSlotFnIndex(slotId)));
          }
          continue;
        }
        if (stmt.isFetch) {
          emitExpr(stmt.args[0], locals, out);
          out.push(OP.I32_CONST, ...encodeSLEB128(userFnIndex.get(stmt.args[1].name)));
          out.push(OP.CALL, 46);
          continue;
        }
        if (stmt.isTimer) {
          emitExpr(stmt.args[0], locals, out);
          out.push(OP.I32_CONST, ...encodeSLEB128(userFnIndex.get(stmt.args[1].name)));
          out.push(OP.CALL, stmt.name === 'after' ? 44 : 45);
          continue;
        }
        for (const arg of stmt.args) {
          emitExpr(arg, locals, out);
        }
        if (stmt.isExtern) {
          out.push(OP.CALL, ...encodeULEB128(externFnIndex.get(stmt.name)));
          const targetEx = ir.externs.get(stmt.name);
          if (targetEx.returnType !== 'void') out.push(OP.DROP);
        } else {
          out.push(OP.CALL, ...encodeULEB128(userFnIndex.get(stmt.name)));
          const targetFn = ir.functions.get(stmt.name);
          if (targetFn.returnType !== 'void') {
            out.push(OP.DROP);
          }
        }
      } else if (stmt.kind === 'If') {
        emitExpr(stmt.cond, locals, out);
        out.push(OP.IF, TYPE.VOID);
        emitStmts(stmt.thenBranch, locals, out, dirtySlots, hasMutations, mutatedStates);
        if (stmt.elseBranch) {
          out.push(OP.ELSE);
          emitStmts(stmt.elseBranch, locals, out, dirtySlots, hasMutations, mutatedStates);
        }
        out.push(OP.END);
      } else if (stmt.kind === 'While') {
        out.push(OP.BLOCK, TYPE.VOID);
        out.push(OP.LOOP, TYPE.VOID);
        emitExpr(stmt.cond, locals, out);
        out.push(OP.I32_EQZ);
        out.push(OP.BR_IF, 1);
        emitStmts(stmt.body, locals, out, dirtySlots, hasMutations, mutatedStates);
        out.push(OP.BR, 0);
        out.push(OP.END);
        out.push(OP.END);
      } else if (stmt.kind === 'ForStmt') {
        const isF64 = stmt.elemType === 'f64';
        emitExpr(stmt.listExpr, locals, out);
        out.push(OP.LOCAL_TEE, ...encodeULEB128(stmt.ptrLocal));
        out.push(OP.I32_LOAD, 0x02, 0x00);
        out.push(OP.LOCAL_SET, ...encodeULEB128(stmt.lenLocal));
        out.push(OP.I32_CONST, 0, OP.LOCAL_SET, ...encodeULEB128(stmt.idxLocal));
        out.push(OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID);
        out.push(OP.LOCAL_GET, ...encodeULEB128(stmt.idxLocal));
        out.push(OP.LOCAL_GET, ...encodeULEB128(stmt.lenLocal));
        out.push(OP.I32_GE_S, OP.BR_IF, 1);
        // load item
        out.push(OP.LOCAL_GET, ...encodeULEB128(stmt.ptrLocal), OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
        out.push(OP.LOCAL_GET, ...encodeULEB128(stmt.idxLocal), OP.I32_CONST, isF64 ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
        out.push(isF64 ? OP.F64_LOAD : OP.I32_LOAD, isF64 ? 0x03 : 0x02, 0x00);
        out.push(OP.LOCAL_SET, ...encodeULEB128(stmt.itemLocal));
        emitStmts(stmt.body, stmt.loopLocals || locals, out, dirtySlots, hasMutations, mutatedStates);
        out.push(OP.LOCAL_GET, ...encodeULEB128(stmt.idxLocal), OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, ...encodeULEB128(stmt.idxLocal));
        out.push(OP.BR, 0, OP.END, OP.END);
      } else if (stmt.kind === 'Spawn') {
        const wIdx = userFnIndex.get(stmt.fnName);
        const cbIdx = userFnIndex.get(stmt.callbackName);
        if (stmt.args.length === 0) {
          out.push(OP.I32_CONST, ...encodeSLEB128(wIdx));
          out.push(OP.I32_CONST, ...encodeSLEB128(cbIdx));
          out.push(OP.CALL, 35);
        } else {
          out.push(OP.I32_CONST, ...encodeSLEB128(wIdx));
          emitExpr(stmt.args[0], locals, out);
          out.push(OP.I32_CONST, ...encodeSLEB128(cbIdx));
          out.push(OP.CALL, 36);
        }
      } else if (stmt.kind === 'Assert') {
        emitExpr(stmt.expr, locals, out);
        out.push(OP.I32_EQZ);
        out.push(OP.IF, TYPE.VOID);
          out.push(OP.I32_CONST, 5); // code 5 = assertion failed
          out.push(OP.I32_CONST, ...encodeSLEB128(stmt.line || 0));
          out.push(OP.I32_CONST, 0, OP.I32_CONST, 0);
          out.push(OP.CALL, 27);
          out.push(OP.UNREACHABLE);
        out.push(OP.END);
      } else if (stmt.kind === 'Return') {
        emitFlushSlots(dirtySlots, hasMutations, mutatedStates, out);
        if (stmt.expr) {
          emitExpr(stmt.expr, locals, out);
        }
        out.push(OP.RETURN);
      }
    }
  };

  const emitUiNode = (node, parentLocalIdx, depth, uiLocals, out, insideFor) => {
    if (node.kind === 'TextNode') {
      out.push(OP.LOCAL_GET, ...encodeULEB128(parentLocalIdx));
      out.push(OP.I32_CONST, ...encodeSLEB128(node.strRef.offset));
      out.push(OP.I32_CONST, ...encodeSLEB128(node.strRef.len));
      out.push(OP.CALL, 3);
      out.push(OP.CALL, 2);
    } else if (node.kind === 'ReactiveText') {
      out.push(OP.LOCAL_GET, ...encodeULEB128(parentLocalIdx));
      if (!insideFor) {
        out.push(OP.I32_CONST, ...encodeSLEB128(node.slotId));
        emitExpr(node.expr, uiLocals, out);
        if (node.exprType === 'f64') out.push(OP.CALL, 9);
        else if (node.exprType === 'str') out.push(OP.CALL, 11);
        else out.push(OP.CALL, 4);
      } else {
        emitExpr(node.expr, uiLocals, out);
        if (node.exprType === 'f64') out.push(OP.CALL, 23);
        else if (node.exprType === 'str') out.push(OP.CALL, 21);
        else out.push(OP.CALL, 22);
      }
      out.push(OP.CALL, 2);
    } else if (node.kind === 'UiIf') {
      if (!insideFor) {
        const containerLocal = depth;
        out.push(OP.I32_CONST, ...encodeSLEB128(node.slotId));
        emitExpr(node.cond, uiLocals, out);
        out.push(OP.CALL, 7);
        out.push(OP.LOCAL_SET, ...encodeULEB128(containerLocal));
        for (const child of node.children) {
          emitUiNode(child, containerLocal, depth + 1, uiLocals, out, false);
        }
        out.push(OP.LOCAL_GET, ...encodeULEB128(parentLocalIdx));
        out.push(OP.LOCAL_GET, ...encodeULEB128(containerLocal));
        out.push(OP.CALL, 2);
      } else {
        emitExpr(node.cond, uiLocals, out);
        out.push(OP.IF, TYPE.VOID);
        for (const child of node.children) {
          emitUiNode(child, parentLocalIdx, depth, uiLocals, out, true);
        }
        out.push(OP.END);
      }
    } else if (node.kind === 'UiFor') {
      if (node.isNested) {
        const b = node.nestedBaseLocal; // idx=b, len=b+1, ptr=b+2, item=b+3
        const isF64 = node.elemType === 'f64';
        emitExpr(node.listExpr, uiLocals, out);
        out.push(OP.LOCAL_TEE, ...encodeULEB128(b + 2));
        out.push(OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, ...encodeULEB128(b + 1));
        out.push(OP.I32_CONST, 0, OP.LOCAL_SET, ...encodeULEB128(b));
        out.push(OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID);
        out.push(OP.LOCAL_GET, ...encodeULEB128(b), OP.LOCAL_GET, ...encodeULEB128(b + 1), OP.I32_GE_S, OP.BR_IF, 1);
        out.push(OP.LOCAL_GET, ...encodeULEB128(b + 2), OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
        out.push(OP.LOCAL_GET, ...encodeULEB128(b), OP.I32_CONST, isF64 ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
        out.push(isF64 ? OP.F64_LOAD : OP.I32_LOAD, isF64 ? 0x03 : 0x02, 0x00);
        out.push(OP.LOCAL_SET, ...encodeULEB128(b + 3));
        for (const child of node.children) {
          emitUiNode(child, parentLocalIdx, depth, node.loopLocals, out, true);
        }
        out.push(OP.LOCAL_GET, ...encodeULEB128(b), OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, ...encodeULEB128(b));
        out.push(OP.BR, 0, OP.END, OP.END);
        return;
      }
      const containerLocal = depth;
      out.push(OP.I32_CONST, ...encodeSLEB128(node.slotId));
      out.push(OP.CALL, 13);
      out.push(OP.LOCAL_SET, ...encodeULEB128(containerLocal));
      out.push(OP.LOCAL_GET, ...encodeULEB128(parentLocalIdx));
      out.push(OP.LOCAL_GET, ...encodeULEB128(containerLocal));
      out.push(OP.CALL, 2);
      out.push(OP.CALL, ...encodeULEB128(syncSlotFnIndex(node.slotId)));
    } else if (node.kind === 'Element') {
      const elLocal = depth;
      out.push(OP.I32_CONST, ...encodeSLEB128(node.tagRef.offset));
      out.push(OP.I32_CONST, ...encodeSLEB128(node.tagRef.len));
      out.push(OP.CALL, 0);
      out.push(OP.LOCAL_SET, ...encodeULEB128(elLocal));

      for (const attr of node.attrs) {
        if (attr.kind === 'string') {
          out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
          out.push(OP.I32_CONST, ...encodeSLEB128(attr.keyRef.offset));
          out.push(OP.I32_CONST, ...encodeSLEB128(attr.keyRef.len));
          out.push(OP.I32_CONST, ...encodeSLEB128(attr.valRef.offset));
          out.push(OP.I32_CONST, ...encodeSLEB128(attr.valRef.len));
          out.push(OP.CALL, 1);
        } else if (attr.kind === 'expr') {
          if (!insideFor) {
            out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
            out.push(OP.I32_CONST, ...encodeSLEB128(attr.slotId));
            out.push(OP.I32_CONST, ...encodeSLEB128(attr.keyRef.offset));
            out.push(OP.I32_CONST, ...encodeSLEB128(attr.keyRef.len));
            out.push(OP.CALL, 15);
            out.push(OP.I32_CONST, ...encodeSLEB128(attr.slotId));
            emitExpr(attr.expr, uiLocals, out);
            out.push(OP.CALL, attr.exprType === 'str' ? 16 : 17);
          } else {
            out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
            out.push(OP.I32_CONST, ...encodeSLEB128(attr.keyRef.offset));
            out.push(OP.I32_CONST, ...encodeSLEB128(attr.keyRef.len));
            emitExpr(attr.expr, uiLocals, out);
            if (attr.exprType === 'bool') out.push(OP.CALL, 24);
            else if (attr.exprType === 'str') out.push(OP.CALL, 26);
            else out.push(OP.DROP, OP.DROP, OP.DROP, OP.DROP);
          }
        } else if (attr.kind === 'handler') {
          if (attr.isBuiltinHistory) {
            out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
            out.push(OP.I32_CONST, attr.value === 'redo' ? 1 : 0);
            out.push(OP.CALL, 30);
            continue;
          }
          const targetFnIdx = userFnIndex.get(attr.value);
          if (attr.key === 'on_click') {
            if (attr.args && attr.args.length === 1) {
              out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
              out.push(OP.I32_CONST, ...encodeSLEB128(targetFnIdx));
              emitExpr(attr.args[0], uiLocals, out);
              out.push(OP.CALL, 18);
            } else {
              out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
              out.push(OP.I32_CONST, ...encodeSLEB128(targetFnIdx));
              out.push(OP.CALL, 6);
            }
          } else if (attr.key === 'on_change') {
            if (attr.args && attr.args.length === 1) {
              out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
              out.push(OP.I32_CONST, ...encodeSLEB128(targetFnIdx));
              emitExpr(attr.args[0], uiLocals, out);
              out.push(OP.CALL, 25);
            }
          } else if (attr.key === 'on_input') {
            out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
            out.push(OP.I32_CONST, ...encodeSLEB128(targetFnIdx));
            out.push(OP.CALL, 19);
          } else if (attr.key === 'on_submit') {
            out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
            out.push(OP.I32_CONST, ...encodeSLEB128(targetFnIdx));
            out.push(OP.CALL, 20);
          }
        }
      }

      for (const child of node.children) {
        emitUiNode(child, elLocal, depth + 1, uiLocals, out, insideFor);
      }

      out.push(OP.LOCAL_GET, ...encodeULEB128(parentLocalIdx));
      out.push(OP.LOCAL_GET, ...encodeULEB128(elLocal));
      out.push(OP.CALL, 2);
    }
  };

  const codeBodies = [];

  // Runtime 0: __volt_alloc(size: i32) -> i32 (with optional memory budget check)
  {
    const allocCode = [
      OP.LOCAL_GET, 0, OP.I32_CONST, 7, OP.I32_ADD, OP.I32_CONST, ...encodeSLEB128(-8), OP.I32_AND,
      OP.LOCAL_SET, 0,
      OP.GLOBAL_GET, ...encodeULEB128(heapPtrGlobalIdx),
      OP.LOCAL_TEE, 1,
      OP.LOCAL_GET, 0, OP.I32_ADD,
      OP.LOCAL_TEE, 2
    ];
    if (ir.budget?.memory) {
      allocCode.push(
        OP.LOCAL_GET, 2, OP.GLOBAL_GET, ...encodeULEB128(fromBaseGlobalIdx), OP.I32_SUB,
        OP.I32_CONST, ...encodeSLEB128(ir.budget.memory),
        OP.I32_GT_S,
        OP.IF, TYPE.VOID,
          OP.I32_CONST, 4, // code 4 = memory budget exceeded
          OP.I32_CONST, 0,
          OP.LOCAL_GET, 2, OP.GLOBAL_GET, ...encodeULEB128(fromBaseGlobalIdx), OP.I32_SUB,
          OP.I32_CONST, ...encodeSLEB128(ir.budget.memory),
          OP.CALL, 27,
          OP.UNREACHABLE,
        OP.END
      );
    }
    allocCode.push(
      OP.MEMORY_SIZE, 0, OP.I32_CONST, 16, OP.I32_SHL,
      OP.LOCAL_TEE, 3,
      OP.I32_GT_S,
      OP.IF, TYPE.VOID,
        OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.I32_SUB,
        OP.I32_CONST, ...encodeSLEB128(65535), OP.I32_ADD,
        OP.I32_CONST, 16, OP.I32_DIV_S,
        OP.MEMORY_GROW, 0, OP.DROP,
      OP.END,
      OP.LOCAL_GET, 2, OP.GLOBAL_SET, ...encodeULEB128(heapPtrGlobalIdx),
      OP.LOCAL_GET, 1
    );
    codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], allocCode));
  }

  // Runtime 1: __str_concat(a, b) -> ptr
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 2,
    OP.LOCAL_GET, 1, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
    OP.I32_CONST, 4, OP.LOCAL_GET, 2, OP.I32_ADD, OP.LOCAL_GET, 3, OP.I32_ADD,
    OP.CALL, ...encodeULEB128(FN_ALLOC),
    OP.LOCAL_TEE, 4,
    OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.I32_ADD, OP.I32_STORE, 0x02, 0x00,
    OP.I32_CONST, 0, OP.LOCAL_SET, 5,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 5, OP.LOCAL_GET, 2, OP.I32_GE_S, OP.BR_IF, 1,
      OP.LOCAL_GET, 4, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 5, OP.I32_ADD,
      OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 5, OP.I32_ADD, OP.I32_LOAD8_U, 0x00, 0x00,
      OP.I32_STORE8, 0x00, 0x00,
      OP.LOCAL_GET, 5, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 5,
      OP.BR, 0,
    OP.END, OP.END,
    OP.I32_CONST, 0, OP.LOCAL_SET, 5,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 5, OP.LOCAL_GET, 3, OP.I32_GE_S, OP.BR_IF, 1,
      OP.LOCAL_GET, 4, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 2, OP.I32_ADD, OP.LOCAL_GET, 5, OP.I32_ADD,
      OP.LOCAL_GET, 1, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 5, OP.I32_ADD, OP.I32_LOAD8_U, 0x00, 0x00,
      OP.I32_STORE8, 0x00, 0x00,
      OP.LOCAL_GET, 5, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 5,
      OP.BR, 0,
    OP.END, OP.END,
    OP.LOCAL_GET, 4
  ]));

  // Runtime 2: __str_eq(a, b) -> bool
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_TEE, 2,
    OP.LOCAL_GET, 1, OP.I32_LOAD, 0x02, 0x00, OP.I32_NE,
    OP.IF, TYPE.VOID, OP.I32_CONST, 0, OP.RETURN, OP.END,
    OP.I32_CONST, 0, OP.LOCAL_SET, 3,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 3, OP.LOCAL_GET, 2, OP.I32_GE_S, OP.BR_IF, 1,
      OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 3, OP.I32_ADD, OP.I32_LOAD8_U, 0x00, 0x00,
      OP.LOCAL_GET, 1, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 3, OP.I32_ADD, OP.I32_LOAD8_U, 0x00, 0x00,
      OP.I32_NE,
      OP.IF, TYPE.VOID, OP.I32_CONST, 0, OP.RETURN, OP.END,
      OP.LOCAL_GET, 3, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 3,
      OP.BR, 0,
    OP.END, OP.END,
    OP.I32_CONST, 1
  ]));

  // Runtime 3: __list_new(cap, elemSize) -> hdr
  codeBodies.push(makeBody([TYPE.I32], [
    OP.I32_CONST, 12, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_TEE, 2,
    OP.I32_CONST, 0, OP.I32_STORE, 0x02, 0x00,
    OP.LOCAL_GET, 2, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 0, OP.I32_STORE, 0x02, 0x00,
    OP.LOCAL_GET, 2, OP.I32_CONST, 8, OP.I32_ADD,
    OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.I32_MUL, OP.CALL, ...encodeULEB128(FN_ALLOC),
    OP.I32_STORE, 0x02, 0x00,
    OP.LOCAL_GET, 2
  ]));

  // Runtime 4: __list_push_4(hdr, val)
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 2,
    OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
    OP.LOCAL_GET, 0, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 4,
    OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.I32_GE_S,
    OP.IF, TYPE.VOID,
      OP.LOCAL_GET, 3, OP.I32_CONST, 2, OP.I32_MUL, OP.LOCAL_SET, 3,
      OP.LOCAL_GET, 3, OP.I32_CONST, 4, OP.I32_MUL, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 5,
      OP.I32_CONST, 0, OP.LOCAL_SET, 6,
      OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
        OP.LOCAL_GET, 6, OP.LOCAL_GET, 2, OP.I32_GE_S, OP.BR_IF, 1,
        OP.LOCAL_GET, 5, OP.LOCAL_GET, 6, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD,
        OP.LOCAL_GET, 4, OP.LOCAL_GET, 6, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00,
        OP.I32_STORE, 0x02, 0x00,
        OP.LOCAL_GET, 6, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 6,
        OP.BR, 0,
      OP.END, OP.END,
      OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 3, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 0, OP.I32_CONST, 8, OP.I32_ADD, OP.LOCAL_GET, 5, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 5, OP.LOCAL_SET, 4,
    OP.END,
    OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD,
    OP.LOCAL_GET, 1, OP.I32_STORE, 0x02, 0x00,
    OP.LOCAL_GET, 0, OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_ADD, OP.I32_STORE, 0x02, 0x00
  ]));

  // Runtime 5: __list_push_8(hdr, val:f64)
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 2,
    OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
    OP.LOCAL_GET, 0, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 4,
    OP.LOCAL_GET, 2, OP.LOCAL_GET, 3, OP.I32_GE_S,
    OP.IF, TYPE.VOID,
      OP.LOCAL_GET, 3, OP.I32_CONST, 2, OP.I32_MUL, OP.LOCAL_SET, 3,
      OP.LOCAL_GET, 3, OP.I32_CONST, 8, OP.I32_MUL, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 5,
      OP.I32_CONST, 0, OP.LOCAL_SET, 6,
      OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
        OP.LOCAL_GET, 6, OP.LOCAL_GET, 2, OP.I32_GE_S, OP.BR_IF, 1,
        OP.LOCAL_GET, 5, OP.LOCAL_GET, 6, OP.I32_CONST, 3, OP.I32_SHL, OP.I32_ADD,
        OP.LOCAL_GET, 4, OP.LOCAL_GET, 6, OP.I32_CONST, 3, OP.I32_SHL, OP.I32_ADD, OP.F64_LOAD, 0x03, 0x00,
        OP.F64_STORE, 0x03, 0x00,
        OP.LOCAL_GET, 6, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 6,
        OP.BR, 0,
      OP.END, OP.END,
      OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 3, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 0, OP.I32_CONST, 8, OP.I32_ADD, OP.LOCAL_GET, 5, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 5, OP.LOCAL_SET, 4,
    OP.END,
    OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.I32_CONST, 3, OP.I32_SHL, OP.I32_ADD,
    OP.LOCAL_GET, 1, OP.F64_STORE, 0x03, 0x00,
    OP.LOCAL_GET, 0, OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_ADD, OP.I32_STORE, 0x02, 0x00
  ]));

  // Runtime 6: __list_remove_4(hdr, idx)
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 2,
    OP.LOCAL_GET, 1, OP.I32_CONST, 0, OP.I32_LT_S,
    OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.I32_GE_S,
    OP.I32_OR,
    OP.IF, TYPE.VOID, OP.RETURN, OP.END,
    OP.LOCAL_GET, 0, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
    OP.LOCAL_GET, 1, OP.LOCAL_SET, 4,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_SUB, OP.I32_GE_S, OP.BR_IF, 1,
      OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD,
      OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.I32_CONST, 1, OP.I32_ADD, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00,
      OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 4, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 4,
      OP.BR, 0,
    OP.END, OP.END,
    OP.LOCAL_GET, 0, OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_SUB, OP.I32_STORE, 0x02, 0x00
  ]));

  // Runtime 7: __list_remove_8(hdr, idx)
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 2,
    OP.LOCAL_GET, 1, OP.I32_CONST, 0, OP.I32_LT_S,
    OP.LOCAL_GET, 1, OP.LOCAL_GET, 2, OP.I32_GE_S,
    OP.I32_OR,
    OP.IF, TYPE.VOID, OP.RETURN, OP.END,
    OP.LOCAL_GET, 0, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
    OP.LOCAL_GET, 1, OP.LOCAL_SET, 4,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 4, OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_SUB, OP.I32_GE_S, OP.BR_IF, 1,
      OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.I32_CONST, 3, OP.I32_SHL, OP.I32_ADD,
      OP.LOCAL_GET, 3, OP.LOCAL_GET, 4, OP.I32_CONST, 1, OP.I32_ADD, OP.I32_CONST, 3, OP.I32_SHL, OP.I32_ADD, OP.F64_LOAD, 0x03, 0x00,
      OP.F64_STORE, 0x03, 0x00,
      OP.LOCAL_GET, 4, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 4,
      OP.BR, 0,
    OP.END, OP.END,
    OP.LOCAL_GET, 0, OP.LOCAL_GET, 2, OP.I32_CONST, 1, OP.I32_SUB, OP.I32_STORE, 0x02, 0x00
  ]));

  // Runtime 8: __bounds_check(idx, len, line)
  codeBodies.push(makeBody([], [
    OP.LOCAL_GET, 0, OP.I32_CONST, 0, OP.I32_LT_S,
    OP.LOCAL_GET, 0, OP.LOCAL_GET, 1, OP.I32_GE_S,
    OP.I32_OR,
    OP.IF, TYPE.VOID,
      OP.I32_CONST, 1, // code 1 = out of bounds
      OP.LOCAL_GET, 2, // line
      OP.LOCAL_GET, 0, // idx
      OP.LOCAL_GET, 1, // len
      OP.CALL, 27,     // volt_panic
      OP.UNREACHABLE,
    OP.END
  ]));

  // Runtime 9: __gc_copy_str(ptr) -> newPtr (if ptr < heapBase, it's static data -> return as-is)
  // locals: 0=ptr, 1=len, 2=newPtr, 3=i
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_CONST, ...encodeSLEB128(heapBase), OP.I32_LT_S,
    OP.IF, TYPE.VOID, OP.LOCAL_GET, 0, OP.RETURN, OP.END,
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 1,
    OP.I32_CONST, 4, OP.LOCAL_GET, 1, OP.I32_ADD, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_TEE, 2,
    OP.LOCAL_GET, 1, OP.I32_STORE, 0x02, 0x00,
    OP.I32_CONST, 0, OP.LOCAL_SET, 3,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 3, OP.LOCAL_GET, 1, OP.I32_GE_S, OP.BR_IF, 1,
      OP.LOCAL_GET, 2, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 3, OP.I32_ADD,
      OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 3, OP.I32_ADD, OP.I32_LOAD8_U, 0x00, 0x00,
      OP.I32_STORE8, 0x00, 0x00,
      OP.LOCAL_GET, 3, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 3,
      OP.BR, 0,
    OP.END, OP.END,
    OP.LOCAL_GET, 2
  ]));

  const gcCopyFnForType = (voltType) => {
    if (voltType === 'str') return FN_GC_COPY_STR;
    if (ir.structs.has(voltType)) return gcCopyStructFnIndex.get(voltType) ?? null;
    if (isListType(voltType)) return gcListFnIndex.get(voltType) ?? null;
    if (isMapType(voltType)) return gcMapFnIndex.get(voltType) ?? null;
    return null;
  };

  // Runtime 10: __map_find_i32(mapHdr, key) -> idx | -1
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_TEE, 2,
    OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
    OP.LOCAL_GET, 2, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 4,
    OP.I32_CONST, 0, OP.LOCAL_SET, 5,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 5, OP.LOCAL_GET, 3, OP.I32_GE_S, OP.BR_IF, 1,
      OP.LOCAL_GET, 4, OP.LOCAL_GET, 5, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00,
      OP.LOCAL_GET, 1, OP.I32_EQ,
      OP.IF, TYPE.VOID, OP.LOCAL_GET, 5, OP.RETURN, OP.END,
      OP.LOCAL_GET, 5, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 5,
      OP.BR, 0,
    OP.END, OP.END,
    OP.I32_CONST, ...encodeSLEB128(-1)
  ]));

  // Runtime 11: __map_find_str(mapHdr, keyPtr) -> idx | -1
  codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], [
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_TEE, 2,
    OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
    OP.LOCAL_GET, 2, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 4,
    OP.I32_CONST, 0, OP.LOCAL_SET, 5,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 5, OP.LOCAL_GET, 3, OP.I32_GE_S, OP.BR_IF, 1,
      OP.LOCAL_GET, 4, OP.LOCAL_GET, 5, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00,
      OP.LOCAL_GET, 1, OP.CALL, ...encodeULEB128(FN_STR_EQ),
      OP.IF, TYPE.VOID, OP.LOCAL_GET, 5, OP.RETURN, OP.END,
      OP.LOCAL_GET, 5, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 5,
      OP.BR, 0,
    OP.END, OP.END,
    OP.I32_CONST, ...encodeSLEB128(-1)
  ]));

  // Runtime: __gc_copy_struct_<Name>(ptr) -> newPtr
  for (const sName of structNames) {
    const stDef = ir.structs.get(sName);
    // locals: 0=ptr, 1=newPtr
    const code = [
      OP.LOCAL_GET, 0, OP.I32_CONST, ...encodeSLEB128(heapBase), OP.I32_LT_S,
      OP.IF, TYPE.VOID, OP.LOCAL_GET, 0, OP.RETURN, OP.END,
      OP.I32_CONST, ...encodeSLEB128(stDef.size), OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 1
    ];
    for (const f of stDef.fields.values()) {
      code.push(OP.LOCAL_GET, 1);
      if (f.offset > 0) code.push(OP.I32_CONST, ...encodeSLEB128(f.offset), OP.I32_ADD);
      code.push(OP.LOCAL_GET, 0);
      if (f.offset > 0) code.push(OP.I32_CONST, ...encodeSLEB128(f.offset), OP.I32_ADD);
      if (f.varType === 'f64') {
        code.push(OP.F64_LOAD, 0x03, 0x00, OP.F64_STORE, 0x03, 0x00);
      } else {
        code.push(OP.I32_LOAD, 0x02, 0x00);
        const copyFn = gcCopyFnForType(f.varType);
        if (copyFn !== null) code.push(OP.CALL, ...encodeULEB128(copyFn));
        code.push(OP.I32_STORE, 0x02, 0x00);
      }
    }
    code.push(OP.LOCAL_GET, 1);
    codeBodies.push(makeBody([TYPE.I32], code));
  }

  // Runtime: __gc_copy_list_<T>(hdr) -> newHdr
  for (const lType of gcListTypes) {
    const elemT = listElemType(lType);
    const isF64 = elemT === 'f64';
    const copyElemFn = gcCopyFnForType(elemT);
    // locals: 0=hdr, 1=len, 2=cap, 3=oldData, 4=newHdr, 5=newData, 6=i
    const code = [
      OP.LOCAL_GET, 0, OP.I32_CONST, ...encodeSLEB128(heapBase), OP.I32_LT_S,
      OP.IF, TYPE.VOID, OP.LOCAL_GET, 0, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 1,
      // newCap = max(8, len * 2)
      OP.LOCAL_GET, 1, OP.I32_CONST, 2, OP.I32_MUL, OP.LOCAL_TEE, 2,
      OP.I32_CONST, 8, OP.I32_LT_S,
      OP.IF, TYPE.VOID, OP.I32_CONST, 8, OP.LOCAL_SET, 2, OP.END,
      OP.LOCAL_GET, 0, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
      OP.I32_CONST, 12, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_TEE, 4,
      OP.LOCAL_GET, 1, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 4, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 2, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 2, OP.I32_CONST, isF64 ? 8 : 4, OP.I32_MUL, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 5,
      OP.LOCAL_GET, 4, OP.I32_CONST, 8, OP.I32_ADD, OP.LOCAL_GET, 5, OP.I32_STORE, 0x02, 0x00,
      OP.I32_CONST, 0, OP.LOCAL_SET, 6,
      OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
        OP.LOCAL_GET, 6, OP.LOCAL_GET, 1, OP.I32_GE_S, OP.BR_IF, 1,
        OP.LOCAL_GET, 5, OP.LOCAL_GET, 6, OP.I32_CONST, isF64 ? 3 : 2, OP.I32_SHL, OP.I32_ADD,
        OP.LOCAL_GET, 3, OP.LOCAL_GET, 6, OP.I32_CONST, isF64 ? 3 : 2, OP.I32_SHL, OP.I32_ADD,
        ...(isF64
          ? [OP.F64_LOAD, 0x03, 0x00, OP.F64_STORE, 0x03, 0x00]
          : [
              OP.I32_LOAD, 0x02, 0x00,
              ...(copyElemFn !== null ? [OP.CALL, ...encodeULEB128(copyElemFn)] : []),
              OP.I32_STORE, 0x02, 0x00
            ]),
        OP.LOCAL_GET, 6, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 6,
        OP.BR, 0,
      OP.END, OP.END,
      OP.LOCAL_GET, 4
    ];
    codeBodies.push(makeBody([TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], code));
  }

  // Runtime: __gc_copy_map_<K>_<V>(hdr) -> newHdr
  for (const mType of gcMapTypes) {
    const [kT, vT] = mapTypes(mType);
    const kListFn = gcListFnIndex.get(`List<${kT}>`);
    const vListFn = gcListFnIndex.get(`List<${vT}>`);
    codeBodies.push(makeBody([TYPE.I32], [
      OP.LOCAL_GET, 0, OP.I32_CONST, ...encodeSLEB128(heapBase), OP.I32_LT_S,
      OP.IF, TYPE.VOID, OP.LOCAL_GET, 0, OP.RETURN, OP.END,
      OP.I32_CONST, 8, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 1,
      OP.LOCAL_GET, 1,
      OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.CALL, ...encodeULEB128(kListFn),
      OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 1, OP.I32_CONST, 4, OP.I32_ADD,
      OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.CALL, ...encodeULEB128(vListFn),
      OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 1
    ]));
  }

  // Runtime: FN_GC_RUN() -> liveBytes (Two-semispace precise copying GC!)
  // locals: 0=toBase, 1=liveBytes
  {
    const code = [
      // toBase = (fromBase == heapBase) ? heapBase + semiSize : heapBase
      OP.GLOBAL_GET, ...encodeULEB128(fromBaseGlobalIdx),
      OP.I32_CONST, ...encodeSLEB128(heapBase),
      OP.I32_EQ,
      OP.IF, TYPE.I32,
        OP.I32_CONST, ...encodeSLEB128(heapBase),
        OP.GLOBAL_GET, ...encodeULEB128(semiSizeGlobalIdx),
        OP.I32_ADD,
      OP.ELSE,
        OP.I32_CONST, ...encodeSLEB128(heapBase),
      OP.END,
      OP.LOCAL_TEE, 0,
      OP.GLOBAL_SET, ...encodeULEB128(heapPtrGlobalIdx)
    ];
    for (const st of stateList) {
      const copyFn = gcCopyFnForType(st.varType);
      if (copyFn !== null) {
        code.push(OP.GLOBAL_GET, ...encodeULEB128(st.globalIdx));
        code.push(OP.CALL, ...encodeULEB128(copyFn));
        code.push(OP.GLOBAL_SET, ...encodeULEB128(st.globalIdx));
      }
    }
    code.push(
      OP.LOCAL_GET, 0, OP.GLOBAL_SET, ...encodeULEB128(fromBaseGlobalIdx),
      OP.GLOBAL_GET, ...encodeULEB128(heapPtrGlobalIdx),
      OP.LOCAL_GET, 0, OP.I32_SUB
    );
    codeBodies.push(makeBody([TYPE.I32], code));
  }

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
          code.push(OP.CALL, 27); // volt_panic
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
    emitStmts(fn.body, locals, code, dirtySlots, hasMutations, mutatedStates);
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

  // C. Emit __volt_init(rootEl: i32)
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
      const [kT, vT] = mapTypes(st.varType);
      initCode.push(OP.I32_CONST, 8, OP.CALL, ...encodeULEB128(FN_ALLOC));
      initCode.push(OP.GLOBAL_SET, ...encodeULEB128(scratchPtrGlobalIdx));
      initCode.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
      initCode.push(OP.I32_CONST, 8, OP.I32_CONST, 4, OP.CALL, ...encodeULEB128(FN_LIST_NEW));
      initCode.push(OP.I32_STORE, 0x02, 0x00);
      initCode.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 4, OP.I32_ADD);
      initCode.push(OP.I32_CONST, 8, OP.I32_CONST, vT === 'f64' ? 8 : 4, OP.CALL, ...encodeULEB128(FN_LIST_NEW));
      initCode.push(OP.I32_STORE, 0x02, 0x00);
      initCode.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx));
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

  const globalPayload = [
    ...encodeULEB128(globalEntries.length),
    ...globalEntries.flat()
  ];

  const exports = [
    { name: 'memory', kind: 0x02, idx: 0 },
    { name: '__volt_init', kind: 0x00, idx: initFnIndex },
    { name: '__volt_alloc', kind: 0x00, idx: FN_ALLOC },
    { name: '__volt_gc', kind: 0x00, idx: FN_GC_RUN },
    { name: '__volt_check_invariants', kind: 0x00, idx: FN_CHECK_INVARIANTS },
    { name: '__volt_save_globals', kind: 0x00, idx: FN_SAVE_GLOBALS },
    { name: '__volt_restore_globals', kind: 0x00, idx: FN_RESTORE_GLOBALS },
    { name: '__volt_sync_all', kind: 0x00, idx: FN_SYNC_ALL },
    { name: '__volt_get_heap_ptr', kind: 0x00, idx: FN_GET_HEAP_PTR },
    { name: '__volt_set_heap_ptr', kind: 0x00, idx: FN_SET_HEAP_PTR },
    { name: '__volt_get_heap_base', kind: 0x00, idx: FN_GET_HEAP_BASE },
    { name: '__volt_get_from_base', kind: 0x00, idx: FN_GET_FROM_BASE },
    { name: '__volt_set_from_base', kind: 0x00, idx: FN_SET_FROM_BASE },
    { name: '__volt_get_globals_buf', kind: 0x00, idx: FN_GET_GLOBALS_BUF },
    { name: '__volt_get_globals_size', kind: 0x00, idx: FN_GET_GLOBALS_SIZE },
    { name: '__volt_get_history_limit', kind: 0x00, idx: FN_GET_HISTORY_LIMIT },
    { name: '__volt_get_cmd_buf', kind: 0x00, idx: FN_GET_CMD_BUF },
    { name: '__volt_get_cmd_len', kind: 0x00, idx: FN_GET_CMD_LEN },
    { name: '__volt_reset_cmd_buf', kind: 0x00, idx: FN_RESET_CMD_BUF },
    { name: '__volt_set_cmd_mode', kind: 0x00, idx: FN_SET_CMD_MODE }
  ];
  for (const name of userFnNames) {
    exports.push({ name, kind: 0x00, idx: userFnIndex.get(name) });
    exports.push({ name: `__fn_${userFnIndex.get(name)}`, kind: 0x00, idx: userFnIndex.get(name) });
  }
  for (let i = 0; i < (ir.tests || []).length; i++) {
    exports.push({ name: `__volt_test_${i}`, kind: 0x00, idx: testBaseIdx + i });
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
    ...makeSection(SEC.FUNCTION, funcPayload),
    ...makeSection(SEC.MEMORY, memPayload),
    ...makeSection(SEC.GLOBAL, globalPayload),
    ...makeSection(SEC.EXPORT, exportPayload),
    ...makeSection(SEC.CODE, codePayload)
  ];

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
    throw new VoltError(
      `Wasm size budget exceeded: ${wasmBytes.length} bytes > ${ir.budget.wasm_size} bytes`,
      0, 1, '', 'V0501'
    );
  }
  return wasmBytes;
}
