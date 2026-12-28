/**
 * Shared type helper utilities for NUMAN compiler passes.
 * 100% browser-compatible (zero Node.js dependencies).
 */

export function isListType(t) {
  return typeof t === 'string' && t.startsWith('List<') && t.endsWith('>');
}

export function listElemType(t) {
  return t.slice(5, -1);
}

export function isMapType(t) {
  return typeof t === 'string' && t.startsWith('Map<') && t.endsWith('>');
}

export function mapTypes(t) {
  const inner = t.slice(4, -1);
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '<') depth++;
    else if (inner[i] === '>') depth--;
    else if (inner[i] === ',' && depth === 0) return [inner.slice(0, i), inner.slice(i + 1)];
  }
  return ['str', 'i32'];
}

export function isOptionType(t) {
  return typeof t === 'string' && t.startsWith('Option<') && t.endsWith('>');
}

export function optionInnerType(t) {
  return t.slice(7, -1);
}

export function isResultType(t) {
  return typeof t === 'string' && t.startsWith('Result<') && t.endsWith('>');
}

export function resultTypes(t) {
  const inner = t.slice(7, -1);
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '<') depth++;
    else if (inner[i] === '>') depth--;
    else if (inner[i] === ',' && depth === 0) {
      return [inner.slice(0, i), inner.slice(i + 1)];
    }
  }
  return ['i32', 'str'];
}

export function isPointerType(t, structs) {
  return t === 'str' || isListType(t) || isMapType(t) || isOptionType(t) || isResultType(t) || (structs && structs.has(t));
}

export function isFnType(t) {
  return typeof t === 'string' && t.startsWith('fn(');
}

export function parseFnType(t) {
  const arrowIdx = t.lastIndexOf(')->');
  if (arrowIdx === -1) return { params: [], returnType: 'void' };
  const inner = t.slice(3, arrowIdx).trim();
  const returnType = t.slice(arrowIdx + 3).trim();
  if (!inner) return { params: [], returnType };
  const params = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '<' || inner[i] === '(') depth++;
    else if (inner[i] === '>' || inner[i] === ')') depth--;
    else if (inner[i] === ',' && depth === 0) {
      params.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  params.push(inner.slice(start).trim());
  return { params, returnType };
}

export function formatFnType(params, returnType = 'void') {
  return `fn(${params.join(',')})->${returnType}`;
}
