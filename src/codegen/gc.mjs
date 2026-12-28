import { TYPE, OP, encodeULEB128, encodeSLEB128, makeBody } from './encoding.mjs';

/**
 * Runtime Wasm emitters for NUMAN's dynamic disjoint precise copying GC.
 * 100% browser-compatible (zero Node.js dependencies).
 */

export function emitGcCopyStrBody({ heapBase, FN_ALLOC }) {
  return makeBody([TYPE.I32, TYPE.I32, TYPE.I32], [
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
  ]);
}

export function emitGcCopyStructBody({ stDef, heapBase, FN_ALLOC, gcCopyFnForType }) {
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
  return makeBody([TYPE.I32], code);
}

export function emitGcCopyListBody({ elemT, heapBase, FN_ALLOC, copyElemFn }) {
  const isF64 = elemT === 'f64';
  const code = [
    OP.LOCAL_GET, 0, OP.I32_CONST, ...encodeSLEB128(heapBase), OP.I32_LT_S,
    OP.IF, TYPE.VOID, OP.LOCAL_GET, 0, OP.RETURN, OP.END,
    OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 1,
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
  return makeBody([TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32, TYPE.I32], code);
}

export function emitGcCopyMapBody({ isF64Val, heapBase, FN_ALLOC, copyKeyFn, copyValFn }) {
  const valShift = isF64Val ? 3 : 2;
  return makeBody(
    Array.from({ length: 9 }, () => TYPE.I32),
    [
      OP.LOCAL_GET, 0, OP.I32_CONST, ...encodeSLEB128(heapBase), OP.I32_LT_S,
      OP.IF, TYPE.VOID, OP.LOCAL_GET, 0, OP.RETURN, OP.END,
      OP.LOCAL_GET, 0, OP.I32_CONST, 4, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 1,
      OP.LOCAL_GET, 0, OP.I32_CONST, 8, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 2,
      OP.LOCAL_GET, 0, OP.I32_CONST, 12, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 3,
      OP.LOCAL_GET, 0, OP.I32_CONST, 16, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00, OP.LOCAL_SET, 4,
      OP.I32_CONST, 20, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 5,
      OP.LOCAL_GET, 1, OP.I32_CONST, 2, OP.I32_SHL, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 6,
      OP.LOCAL_GET, 1, OP.I32_CONST, valShift, OP.I32_SHL, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 7,
      OP.LOCAL_GET, 1, OP.CALL, ...encodeULEB128(FN_ALLOC), OP.LOCAL_SET, 8,
      OP.LOCAL_GET, 5, OP.LOCAL_GET, 0, OP.I32_LOAD, 0x02, 0x00, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 5, OP.I32_CONST, 4, OP.I32_ADD, OP.LOCAL_GET, 1, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 5, OP.I32_CONST, 8, OP.I32_ADD, OP.LOCAL_GET, 6, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 5, OP.I32_CONST, 12, OP.I32_ADD, OP.LOCAL_GET, 7, OP.I32_STORE, 0x02, 0x00,
      OP.LOCAL_GET, 5, OP.I32_CONST, 16, OP.I32_ADD, OP.LOCAL_GET, 8, OP.I32_STORE, 0x02, 0x00,
      OP.I32_CONST, 0, OP.LOCAL_SET, 9,
      OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
        OP.LOCAL_GET, 9, OP.LOCAL_GET, 1, OP.I32_GE_S, OP.BR_IF, 1,
        OP.LOCAL_GET, 4, OP.LOCAL_GET, 9, OP.I32_ADD, OP.I32_LOAD8_U, 0x00, 0x00,
        OP.IF, TYPE.VOID,
          OP.LOCAL_GET, 8, OP.LOCAL_GET, 9, OP.I32_ADD, OP.I32_CONST, 1, OP.I32_STORE8, 0x00, 0x00,
          OP.LOCAL_GET, 6, OP.LOCAL_GET, 9, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD,
          OP.LOCAL_GET, 2, OP.LOCAL_GET, 9, OP.I32_CONST, 2, OP.I32_SHL, OP.I32_ADD, OP.I32_LOAD, 0x02, 0x00,
          ...(copyKeyFn !== null ? [OP.CALL, ...encodeULEB128(copyKeyFn)] : []),
          OP.I32_STORE, 0x02, 0x00,
          OP.LOCAL_GET, 7, OP.LOCAL_GET, 9, OP.I32_CONST, valShift, OP.I32_SHL, OP.I32_ADD,
          OP.LOCAL_GET, 3, OP.LOCAL_GET, 9, OP.I32_CONST, valShift, OP.I32_SHL, OP.I32_ADD,
          ...(isF64Val
            ? [OP.F64_LOAD, 0x03, 0x00, OP.F64_STORE, 0x03, 0x00]
            : [
                OP.I32_LOAD, 0x02, 0x00,
                ...(copyValFn !== null ? [OP.CALL, ...encodeULEB128(copyValFn)] : []),
                OP.I32_STORE, 0x02, 0x00
              ]),
        OP.ELSE,
          OP.LOCAL_GET, 8, OP.LOCAL_GET, 9, OP.I32_ADD, OP.I32_CONST, 0, OP.I32_STORE8, 0x00, 0x00,
        OP.END,
        OP.LOCAL_GET, 9, OP.I32_CONST, 1, OP.I32_ADD, OP.LOCAL_SET, 9,
        OP.BR, 0,
      OP.END, OP.END,
      OP.LOCAL_GET, 5
    ]
  );
}

export function emitGcRunBody({ heapBase, heapPtrGlobalIdx, fromBaseGlobalIdx, semiSizeGlobalIdx, stateList, gcCopyFnForType }) {
  const code = [
    OP.GLOBAL_GET, ...encodeULEB128(heapPtrGlobalIdx),
    OP.GLOBAL_GET, ...encodeULEB128(fromBaseGlobalIdx),
    OP.I32_SUB,
    OP.LOCAL_SET, 1,
    OP.GLOBAL_GET, ...encodeULEB128(fromBaseGlobalIdx),
    OP.I32_CONST, ...encodeSLEB128(heapBase),
    OP.LOCAL_GET, 1,
    OP.I32_ADD,
    OP.I32_GE_U,
    OP.IF, TYPE.I32,
      OP.I32_CONST, ...encodeSLEB128(heapBase),
    OP.ELSE,
      OP.GLOBAL_GET, ...encodeULEB128(heapPtrGlobalIdx),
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
    OP.LOCAL_GET, 0, OP.I32_SUB,
    OP.LOCAL_SET, 1,
    OP.BLOCK, TYPE.VOID, OP.LOOP, TYPE.VOID,
      OP.LOCAL_GET, 1, OP.I32_CONST, 1, OP.I32_SHL,
      OP.GLOBAL_GET, ...encodeULEB128(semiSizeGlobalIdx),
      OP.I32_LE_S, OP.BR_IF, 1,
      OP.GLOBAL_GET, ...encodeULEB128(semiSizeGlobalIdx),
      OP.I32_CONST, 1, OP.I32_SHL,
      OP.GLOBAL_SET, ...encodeULEB128(semiSizeGlobalIdx),
      OP.BR, 0,
    OP.END, OP.END,
    OP.LOCAL_GET, 1
  );
  return makeBody([TYPE.I32, TYPE.I32], code);
}
