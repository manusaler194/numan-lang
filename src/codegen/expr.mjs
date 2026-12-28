import { TYPE, OP, wasmType, encodeULEB128, encodeSLEB128, encodeF64 } from './encoding.mjs';
import { isListType, listElemType, isMapType, mapTypes, isOptionType, isResultType, parseFnType } from '../types.mjs';

export function createExprEmitter(ctx) {
  const {
    ir, stateList, previewBufOffset, previewFailedGlobalIdx, inPreviewGlobalIdx,
    heapPtrGlobalIdx, fromBaseGlobalIdx,
    scratchPtrGlobalIdx, scratchIdxGlobalIdx, scratchLenGlobalIdx,
    FN_ALLOC, FN_STR_CONCAT, FN_STR_EQ, FN_LIST_NEW, FN_LIST_PUSH4, FN_LIST_PUSH8,
    FN_BOUNDS_CHECK, FN_MAP_FIND_I32, FN_MAP_FIND_STR, FN_CHECK_INVARIANTS,
    userFnIndex, externFnIndex, tableSlotMap, internType
  } = ctx;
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
        const [, vT] = mapTypes(expr.inferredType);
        out.push(OP.I32_CONST, vT === 'f64' ? 8 : 4, OP.CALL, ...encodeULEB128(FN_MAP_NEW));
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
        if (expr.isFnRef) {
          out.push(OP.I32_CONST, ...encodeSLEB128(tableSlotMap.get(expr.name)));
        } else if (locals.has(expr.name)) {
          out.push(OP.LOCAL_GET, ...encodeULEB128(locals.get(expr.name).idx));
        } else {
          out.push(OP.GLOBAL_GET, ...encodeULEB128(ir.states.get(expr.name).globalIdx));
        }
        break;
      case 'Lambda':
        out.push(OP.I32_CONST, ...encodeSLEB128(tableSlotMap.get(expr.synthesizedFnName)));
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
        } else if (expr.isIndirectCall) {
          for (const arg of expr.args) emitExpr(arg, locals, out);
          if (locals.has(expr.name)) {
            out.push(OP.LOCAL_GET, ...encodeULEB128(locals.get(expr.name).idx));
          } else {
            out.push(OP.GLOBAL_GET, ...encodeULEB128(ir.states.get(expr.name).globalIdx));
          }
          const sig = parseFnType(expr.fnType);
          const sigTypeIdx = internType(
            sig.params.map((p) => wasmType(p)),
            sig.returnType === 'void' ? [] : [wasmType(sig.returnType)]
          );
          out.push(OP.CALL_INDIRECT, ...encodeULEB128(sigTypeIdx), 0x00);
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
            out.push(OP.I32_LOAD, 0x02, 0x00); // hdr.count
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
              // load hdr.valsPtr[slot] (hdr+12)
              out.push(OP.GLOBAL_GET, ...encodeULEB128(scratchPtrGlobalIdx), OP.I32_CONST, 12, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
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
        } else if (expr.hoMeta) {
          const { method, srcLocal, lenLocal, idxLocal, elemLocal, accLocal, elemType, bodyType, bodyExpr, hoLocals } = expr.hoMeta;
          const isElemF64 = elemType === 'f64';
          const isBodyF64 = bodyType === 'f64';
          emitExpr(expr.object, locals, out);
          out.push(OP.LOCAL_SET, ...encodeULEB128(srcLocal));
          out.push(OP.LOCAL_GET, ...encodeULEB128(srcLocal), OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, ...encodeULEB128(lenLocal));
          out.push(OP.I32_CONST, 0, OP.LOCAL_SET, ...encodeULEB128(idxLocal));
          // Initialize accumulator
          if (method === 'map') {
            out.push(OP.LOCAL_GET, ...encodeULEB128(lenLocal), OP.I32_CONST, 8, OP.I32_ADD);
            out.push(OP.I32_CONST, isBodyF64 ? 8 : 4, OP.CALL, ...encodeULEB128(FN_LIST_NEW));
            out.push(OP.LOCAL_SET, ...encodeULEB128(accLocal));
          } else if (method === 'filter') {
            out.push(OP.LOCAL_GET, ...encodeULEB128(lenLocal), OP.I32_CONST, 8, OP.I32_ADD);
            out.push(OP.I32_CONST, isElemF64 ? 8 : 4, OP.CALL, ...encodeULEB128(FN_LIST_NEW));
            out.push(OP.LOCAL_SET, ...encodeULEB128(accLocal));
          } else if (method === 'any' || method === 'count') {
            out.push(OP.I32_CONST, 0, OP.LOCAL_SET, ...encodeULEB128(accLocal));
          } else if (method === 'all') {
            out.push(OP.I32_CONST, 1, OP.LOCAL_SET, ...encodeULEB128(accLocal));
          } else if (method === 'find') {
            out.push(OP.I32_CONST, 16, OP.CALL, ...encodeULEB128(FN_ALLOC));
            out.push(OP.LOCAL_TEE, ...encodeULEB128(accLocal));
            out.push(OP.I32_CONST, 1, OP.I32_STORE, 0x02, 0x00); // None
          }
          // Loop over elements
          out.push(OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID);
            out.push(OP.LOCAL_GET, ...encodeULEB128(idxLocal), OP.LOCAL_GET, ...encodeULEB128(lenLocal), OP.I32_GE_S, OP.BR_IF, 1);
            out.push(OP.LOCAL_GET, ...encodeULEB128(srcLocal), OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00);
            out.push(OP.LOCAL_GET, ...encodeULEB128(idxLocal), OP.I32_CONST, isElemF64 ? 3 : 2, OP.I32_SHL, OP.I32_ADD);
            if (isElemF64) out.push(OP.F64_LOAD, 0x03, 0x00);
            else out.push(OP.I32_LOAD, 0x02, 0x00);
            out.push(OP.LOCAL_SET, ...encodeULEB128(elemLocal));
            if (method === 'map') {
              out.push(OP.LOCAL_GET, ...encodeULEB128(accLocal));
              emitExpr(bodyExpr, hoLocals, out);
              out.push(OP.CALL, ...encodeULEB128(isBodyF64 ? FN_LIST_PUSH8 : FN_LIST_PUSH4));
            } else if (method === 'filter') {
              emitExpr(bodyExpr, hoLocals, out);
              out.push(OP.IF, TYPE.VOID);
                out.push(OP.LOCAL_GET, ...encodeULEB128(accLocal));
                out.push(OP.LOCAL_GET, ...encodeULEB128(elemLocal));
                out.push(OP.CALL, ...encodeULEB128(isElemF64 ? FN_LIST_PUSH8 : FN_LIST_PUSH4));
              out.push(OP.END);
            } else if (method === 'any') {
              emitExpr(bodyExpr, hoLocals, out);
              out.push(OP.IF, TYPE.VOID);
                out.push(OP.I32_CONST, 1, OP.LOCAL_SET, ...encodeULEB128(accLocal));
                out.push(OP.BR, 2);
              out.push(OP.END);
            } else if (method === 'all') {
              emitExpr(bodyExpr, hoLocals, out);
              out.push(OP.I32_EQZ);
              out.push(OP.IF, TYPE.VOID);
                out.push(OP.I32_CONST, 0, OP.LOCAL_SET, ...encodeULEB128(accLocal));
                out.push(OP.BR, 2);
              out.push(OP.END);
            } else if (method === 'count') {
              emitExpr(bodyExpr, hoLocals, out);
              out.push(OP.IF, TYPE.VOID);
                out.push(OP.LOCAL_GET, ...encodeULEB128(accLocal), OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, ...encodeULEB128(accLocal));
              out.push(OP.END);
            } else if (method === 'find') {
              emitExpr(bodyExpr, hoLocals, out);
              out.push(OP.IF, TYPE.VOID);
                out.push(OP.LOCAL_GET, ...encodeULEB128(accLocal), OP.I32_CONST, 0, OP.I32_STORE, 0x02, 0x00); // Some
                out.push(OP.LOCAL_GET, ...encodeULEB128(accLocal), OP.I32_CONST, 8, OP.I32_ADD);
                out.push(OP.LOCAL_GET, ...encodeULEB128(elemLocal));
                if (isElemF64) out.push(OP.F64_STORE, 0x03, 0x00);
                else out.push(OP.I32_STORE, 0x02, 0x00);
                out.push(OP.BR, 2);
              out.push(OP.END);
            }
            out.push(OP.LOCAL_GET, ...encodeULEB128(idxLocal), OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, ...encodeULEB128(idxLocal));
            out.push(OP.BR, 0);
          out.push(OP.END, OP.END);
          out.push(OP.LOCAL_GET, ...encodeULEB128(accLocal));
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
              out.push(OP.CALL, 27); // numan_panic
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


  return emitExpr;
}
