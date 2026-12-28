import { TYPE, OP, wasmType, encodeULEB128, encodeSLEB128, encodeF64 } from './encoding.mjs';
import { isListType, listElemType, isMapType, mapTypes, isOptionType, isResultType, parseFnType } from '../types.mjs';

export function createStmtEmitter(ctx) {
  const {
    ir, stateList, cmdPtrGlobalIdx, cmdModeGlobalIdx, inPreviewGlobalIdx,
    scratchPtrGlobalIdx, scratchIdxGlobalIdx, scratchLenGlobalIdx,
    FN_ALLOC, FN_LIST_PUSH4, FN_LIST_PUSH8, FN_LIST_REM4, FN_LIST_REM8,
    FN_BOUNDS_CHECK, FN_MAP_CLEAR, FN_MAP_SET_I32_4, FN_MAP_SET_I32_8,
    FN_MAP_SET_STR_4, FN_MAP_SET_STR_8,
    userFnIndex, externFnIndex, syncSlotFnIndex, emitExpr, emitFlushSlots, emitSafepoint
  } = ctx;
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
          if (stmt.method === 'clear') {
            pushHdr();
            out.push(OP.CALL, ...encodeULEB128(FN_MAP_CLEAR));
          } else if (stmt.method === 'set') {
            pushHdr();
            emitExpr(stmt.args[0], locals, out);
            emitExpr(stmt.args[1], locals, out);
            const setFn = kT === 'str'
              ? (vT === 'f64' ? FN_MAP_SET_STR_8 : FN_MAP_SET_STR_4)
              : (vT === 'f64' ? FN_MAP_SET_I32_8 : FN_MAP_SET_I32_4);
            out.push(OP.CALL, ...encodeULEB128(setFn));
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
        emitSafepoint(locals, out);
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
        emitSafepoint(stmt.loopLocals || locals, out);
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


  return emitStmts;
}
