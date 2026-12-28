export const MAGIC = [0x00, 0x61, 0x73, 0x6d];
export const VERSION = [0x01, 0x00, 0x00, 0x00];

export const SEC = {
  TYPE: 1,
  IMPORT: 2,
  FUNCTION: 3,
  TABLE: 4,
  MEMORY: 5,
  GLOBAL: 6,
  EXPORT: 7,
  ELEMENT: 9,
  CODE: 10,
  DATA: 11
};

export const TYPE = {
  I32: 0x7f,
  F64: 0x7c,
  FUNC: 0x60,
  FUNCREF: 0x70,
  VOID: 0x40
};

export const OP = {
  UNREACHABLE: 0x00,
  NOP: 0x01,
  BLOCK: 0x02,
  LOOP: 0x03,
  IF: 0x04,
  ELSE: 0x05,
  END: 0x0b,
  BR: 0x0c,
  BR_IF: 0x0d,
  RETURN: 0x0f,
  CALL: 0x10,
  CALL_INDIRECT: 0x11,
  DROP: 0x1a,
  LOCAL_GET: 0x20,
  LOCAL_SET: 0x21,
  LOCAL_TEE: 0x22,
  GLOBAL_GET: 0x23,
  GLOBAL_SET: 0x24,
  I32_LOAD: 0x28,
  F64_LOAD: 0x2b,
  I32_LOAD8_U: 0x2d,
  I32_STORE: 0x36,
  F64_STORE: 0x39,
  I32_STORE8: 0x3a,
  MEMORY_SIZE: 0x3f,
  MEMORY_GROW: 0x40,
  I32_CONST: 0x41,
  F64_CONST: 0x44,
  I32_EQZ: 0x45,
  I32_EQ: 0x46,
  I32_NE: 0x47,
  I32_LT_S: 0x48,
  I32_GT_S: 0x4a,
  I32_GT_U: 0x4b,
  I32_LE_S: 0x4c,
  I32_GE_S: 0x4e,
  I32_GE_U: 0x4f,
  F64_EQ: 0x61,
  F64_NE: 0x62,
  F64_LT: 0x63,
  F64_GT: 0x64,
  F64_LE: 0x65,
  F64_GE: 0x66,
  I32_ADD: 0x6a,
  I32_SUB: 0x6b,
  I32_MUL: 0x6c,
  I32_DIV_S: 0x6d,
  I32_REM_S: 0x6f,
  I32_AND: 0x71,
  I32_OR: 0x72,
  I32_XOR: 0x73,
  I32_SHL: 0x74,
  I32_SHR_U: 0x76,
  F64_NEG: 0x9a,
  F64_ABS: 0x99,
  F64_SQRT: 0x9f,
  F64_ADD: 0xa0,
  F64_SUB: 0xa1,
  F64_MUL: 0xa2,
  F64_DIV: 0xa3,
  I32_TRUNC_F64_S: 0xaa,
  F64_CONVERT_I32_S: 0xb7
};

export const CMD = {
  SET_TEXT_I32: 1,
  SET_TEXT_F64: 2,
  SET_TEXT_STR: 3,
  SET_ATTR_STR: 4,
  SET_ATTR_I32: 5,
  SET_IF: 6
};

export function wasmType(numanType) {
  return numanType === 'f64' ? TYPE.F64 : TYPE.I32;
}

export function encodeULEB128(val) {
  const bytes = [];
  do {
    let b = val & 0x7f;
    val >>>= 7;
    if (val !== 0) b |= 0x80;
    bytes.push(b);
  } while (val !== 0);
  return bytes;
}

export function encodeSLEB128(val) {
  const bytes = [];
  let more = true;
  while (more) {
    let b = val & 0x7f;
    val >>= 7;
    if ((val === 0 && (b & 0x40) === 0) || (val === -1 && (b & 0x40) !== 0)) {
      more = false;
    } else {
      b |= 0x80;
    }
    bytes.push(b);
  }
  return bytes;
}

export function encodeF64(val) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, val, true);
  return Array.from(new Uint8Array(buf));
}

export function encodeString(str) {
  const utf8 = new TextEncoder().encode(str);
  return [...encodeULEB128(utf8.length), ...utf8];
}

export function makeSection(id, payload) {
  return [id, ...encodeULEB128(payload.length), ...payload];
}

export function makeBody(extraLocalTypes, code) {
  const groups = [];
  for (const t of extraLocalTypes) {
    if (groups.length > 0 && groups[groups.length - 1].type === t) {
      groups[groups.length - 1].count++;
    } else {
      groups.push({ count: 1, type: t });
    }
  }
  const localsHeader = [
    ...encodeULEB128(groups.length),
    ...groups.flatMap((g) => [...encodeULEB128(g.count), g.type])
  ];
  const body = [...localsHeader, ...code, OP.END];
  return [...encodeULEB128(body.length), ...body];
}

export function align8(n) {
  return (n + 7) & ~7;
}
