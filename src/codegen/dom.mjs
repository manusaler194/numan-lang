import { TYPE, OP, wasmType, encodeULEB128, encodeSLEB128, encodeF64 } from './encoding.mjs';
import { isListType, listElemType, isMapType, mapTypes, isOptionType, isResultType, parseFnType } from '../types.mjs';

export function createDomEmitter(ctx) {
  const {
    ir, userFnIndex, syncSlotFnIndex, emitExpr
  } = ctx;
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


  return emitUiNode;
}
