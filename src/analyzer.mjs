import { VoltError } from './lexer.mjs';

const LIST_MUTATORS = new Set(['push', 'pop', 'set', 'remove', 'clear']);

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

  const err = (msg, node, code = 'V0301') =>
    new VoltError(msg, node?.line || 0, node?.col || 1, source, code);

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
      throw err(`Duplicate enum '${en.name}'`, en, 'V0302');
    }
    const variants = new Map();
    en.variants.forEach((v, idx) => {
      if (variants.has(v)) throw err(`Duplicate variant '${v}' in enum '${en.name}'`, en, 'V0302');
      variants.set(v, idx);
    });
    enums.set(en.name, { name: en.name, variants });
  }

  // 0b. Register structs and compute field byte offsets (aligned)
  for (const st of program.structs || []) {
    if (structs.has(st.name)) {
      throw err(`Duplicate struct '${st.name}'`, st, 'V0303');
    }
    let offset = 0;
    const fields = new Map();
    for (const f of st.fields) {
      if (fields.has(f.name)) {
        throw err(`Duplicate field '${f.name}' in struct '${st.name}'`, st, 'V0303');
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
      throw err(`Duplicate state '${st.name}'`, st, 'V0304');
    }
    let initVal = 0;
    let initItems = null;
    if (isListType(st.varType)) {
      if (st.init.kind !== 'ListLit') {
        throw err(`List state '${st.name}' must be initialized with [...]`, st.init, 'V0305');
      }
      const elemT = listElemType(st.varType);
      if (structs.has(elemT)) {
        initItems = st.init.items.map((item) => {
          if (item.kind !== 'StructLit' || item.name !== elemT) {
            throw err(`Expected ${elemT} literal in List<${elemT}>`, item, 'V0305');
          }
          const stDef = structs.get(elemT);
          const fieldVals = new Map();
          for (const f of item.fields) {
            const fDef = stDef.fields.get(f.name);
            if (!fDef) throw err(`Unknown field '${f.name}' on '${elemT}'`, item, 'V0306');
            fieldVals.set(f.name, evalConstExpr(f.value, fDef.varType, internLenString, enums, err));
          }
          if (fieldVals.size !== stDef.fields.size) {
            throw err(`Incomplete ${elemT} literal`, item, 'V0306');
          }
          return { kind: 'struct', structDef: stDef, fieldVals };
        });
      } else {
        initItems = st.init.items.map((item) => evalConstExpr(item, elemT, internLenString, enums, err));
      }
      initVal = 0;
    } else if (isMapType(st.varType)) {
      if (st.init.kind !== 'MapLit') {
        throw err(`Map state '${st.name}' must be initialized with {}`, st.init, 'V0305');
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

  // 2. Register externs, functions & components
  for (const ex of program.externs || []) {
    if (externs.has(ex.name) || functions.has(ex.name)) {
      throw err(`Duplicate function '${ex.name}'`, ex, 'V0307');
    }
    externs.set(ex.name, ex);
  }
  for (const fn of program.functions) {
    if (functions.has(fn.name) || externs.has(fn.name)) {
      throw err(`Duplicate function '${fn.name}'`, fn, 'V0307');
    }
    functions.set(fn.name, fn);
  }
  for (const comp of program.components || []) {
    if (components.has(comp.name)) {
      throw err(`Duplicate component '${comp.name}'`, comp, 'V0307');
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

  // 3. Type-check expressions and collect direct state & callee dependencies
  const checkExpr = (expr, locals, deps = null, calledFns = null, expectedType = null) => {
    switch (expr.kind) {
      case 'IntLit':
        expr.inferredType = 'i32';
        return 'i32';
      case 'FloatLit':
        expr.inferredType = 'f64';
        return 'f64';
      case 'BoolLit':
        expr.inferredType = 'bool';
        return 'bool';
      case 'StrLit':
        expr.strRef = internLenString(expr.value);
        expr.inferredType = 'str';
        return 'str';
      case 'MapLit':
        if (!expectedType || !isMapType(expectedType)) {
          throw err(`Cannot infer Map<K, V> type for '{}'`, expr, 'V0305');
        }
        expr.inferredType = expectedType;
        return expectedType;
      case 'ListLit': {
        if (!expectedType || !isListType(expectedType)) {
          throw err(`Cannot infer List<T> type for [...]`, expr, 'V0305');
        }
        const elemT = listElemType(expectedType);
        for (const it of expr.items) {
          const itT = checkExpr(it, locals, deps, calledFns, elemT);
          if (itT !== elemT) throw err(`List item expects ${elemT}, got ${itT}`, it, 'V0305');
        }
        expr.elemType = elemT;
        expr.inferredType = expectedType;
        return expectedType;
      }
      case 'InterpExpr': {
        const innerT = checkExpr(expr.expr, locals, deps, calledFns);
        if (!['str', 'i32', 'f64', 'bool'].includes(innerT)) {
          throw err(`Cannot interpolate ${innerT} into string`, expr, 'V0317');
        }
        expr.innerType = innerT;
        expr.inferredType = 'str';
        return 'str';
      }
      case 'OptionSome': {
        const innerExpected = expectedType && isOptionType(expectedType) ? optionInnerType(expectedType) : null;
        const innerT = checkExpr(expr.expr, locals, deps, calledFns, innerExpected);
        const fullT = `Option<${innerT}>`;
        expr.innerType = innerT;
        expr.inferredType = fullT;
        return fullT;
      }
      case 'OptionNone': {
        if (!expectedType || !isOptionType(expectedType)) {
          throw err(`Cannot infer type of 'None'; add an Option<T> type annotation`, expr, 'V0316');
        }
        expr.innerType = optionInnerType(expectedType);
        expr.inferredType = expectedType;
        return expectedType;
      }
      case 'ResultOk': {
        if (!expectedType || !isResultType(expectedType)) {
          throw err(`Cannot infer error type of 'Ok(...)'; add a Result<T, E> type annotation`, expr, 'V0316');
        }
        const [okT, errT] = resultTypes(expectedType);
        const valT = checkExpr(expr.expr, locals, deps, calledFns, okT);
        if (valT !== okT) throw err(`Ok(...) expects ${okT}, got ${valT}`, expr, 'V0316');
        expr.okType = okT;
        expr.errType = errT;
        expr.inferredType = expectedType;
        return expectedType;
      }
      case 'ResultErr': {
        if (!expectedType || !isResultType(expectedType)) {
          throw err(`Cannot infer ok type of 'Err(...)'; add a Result<T, E> type annotation`, expr, 'V0316');
        }
        const [okT, errT] = resultTypes(expectedType);
        const valT = checkExpr(expr.expr, locals, deps, calledFns, errT);
        if (valT !== errT) throw err(`Err(...) expects ${errT}, got ${valT}`, expr, 'V0316');
        expr.okType = okT;
        expr.errType = errT;
        expr.inferredType = expectedType;
        return expectedType;
      }
      case 'IfExpr': {
        const ct = checkExpr(expr.cond, locals, deps, calledFns);
        if (ct !== 'bool') {
          throw err(`'if' expression condition must be bool, got ${ct}`, expr, 'V0310');
        }
        const tt = checkExpr(expr.thenExpr, locals, deps, calledFns, expectedType);
        const ft = checkExpr(expr.elseExpr, locals, deps, calledFns, expectedType || tt);
        if (tt !== ft) {
          throw err(`'if' expression branches must match (${tt} vs ${ft})`, expr, 'V0311');
        }
        expr.inferredType = tt;
        return tt;
      }
      case 'MatchExpr': {
        const st = checkExpr(expr.subject, locals, deps, calledFns);
        if (expr.arms.length === 0) {
          throw err(`'match' expression must have at least one arm`, expr, 'V0312');
        }
        if (isOptionType(st)) {
          const innerT = optionInnerType(st);
          const covered = new Set();
          let resultType = null;
          for (const arm of expr.arms) {
            if (arm.patternKind !== 'Some' && arm.patternKind !== 'None') {
              throw err(`Expected 'Some(x)' or 'None' for ${st}`, arm, 'V0313');
            }
            if (covered.has(arm.patternKind)) {
              throw err(`Duplicate match arm '${arm.patternKind}'`, arm, 'V0313');
            }
            covered.add(arm.patternKind);
            arm.tag = arm.patternKind === 'Some' ? 0 : 1;
            let armLocals = locals;
            if (arm.patternKind === 'Some' && arm.bindName) {
              const idx = locals.size;
              arm.bindLocalIdx = idx;
              arm.bindType = innerT;
              locals.set(`__match_bind_${idx}`, { varType: innerT, idx, internal: true });
              armLocals = new Map(locals);
              armLocals.set(arm.bindName, { varType: innerT, idx });
            }
            arm.armLocals = armLocals;
            const bt = checkExpr(arm.body, armLocals, deps, calledFns, expectedType || resultType);
            if (resultType === null) resultType = bt;
            else if (bt !== resultType) throw err(`Match arm type mismatch: expected ${resultType}, got ${bt}`, arm, 'V0314');
          }
          if (!covered.has('Some') || !covered.has('None')) {
            throw err(`Non-exhaustive match on '${st}': must handle Some and None`, expr, 'V0315');
          }
          expr.matchKind = 'option';
          expr.inferredType = resultType;
          return resultType;
        }
        if (isResultType(st)) {
          const [okT, errT] = resultTypes(st);
          const covered = new Set();
          let resultType = null;
          for (const arm of expr.arms) {
            if (arm.patternKind !== 'Ok' && arm.patternKind !== 'Err') {
              throw err(`Expected 'Ok(x)' or 'Err(e)' for ${st}`, arm, 'V0313');
            }
            if (covered.has(arm.patternKind)) {
              throw err(`Duplicate match arm '${arm.patternKind}'`, arm, 'V0313');
            }
            covered.add(arm.patternKind);
            arm.tag = arm.patternKind === 'Ok' ? 0 : 1;
            const bindT = arm.patternKind === 'Ok' ? okT : errT;
            const idx = locals.size;
            arm.bindLocalIdx = idx;
            arm.bindType = bindT;
            locals.set(`__match_bind_${idx}`, { varType: bindT, idx, internal: true });
            const armLocals = new Map(locals);
            armLocals.set(arm.bindName, { varType: bindT, idx });
            arm.armLocals = armLocals;
            const bt = checkExpr(arm.body, armLocals, deps, calledFns, expectedType || resultType);
            if (resultType === null) resultType = bt;
            else if (bt !== resultType) throw err(`Match arm type mismatch: expected ${resultType}, got ${bt}`, arm, 'V0314');
          }
          if (!covered.has('Ok') || !covered.has('Err')) {
            throw err(`Non-exhaustive match on '${st}': must handle Ok and Err`, expr, 'V0315');
          }
          expr.matchKind = 'result';
          expr.inferredType = resultType;
          return resultType;
        }
        const enumDef = enums.get(st);
        if (!enumDef) {
          throw err(`'match' subject must be an enum, Option, or Result, got '${st}'`, expr, 'V0312');
        }
        const covered = new Set();
        let resultType = null;
        for (const arm of expr.arms) {
          if (arm.patternKind !== 'Enum' || arm.enumName !== enumDef.name) {
            throw err(`Expected variant of enum '${enumDef.name}'`, arm, 'V0313');
          }
          if (!enumDef.variants.has(arm.variant)) {
            throw err(`Enum '${enumDef.name}' has no variant '${arm.variant}'`, arm, 'V0313');
          }
          if (covered.has(arm.variant)) {
            throw err(`Duplicate match arm '${enumDef.name}.${arm.variant}'`, arm, 'V0313');
          }
          covered.add(arm.variant);
          arm.tag = enumDef.variants.get(arm.variant);
          const bt = checkExpr(arm.body, locals, deps, calledFns, expectedType || resultType);
          if (resultType === null) resultType = bt;
          else if (bt !== resultType) {
            throw err(`Match arm type mismatch: expected ${resultType}, got ${bt}`, arm, 'V0314');
          }
        }
        for (const v of enumDef.variants.keys()) {
          if (!covered.has(v)) {
            throw err(`Non-exhaustive match on '${enumDef.name}': missing '${enumDef.name}.${v}'`, expr, 'V0315');
          }
        }
        expr.matchKind = 'enum';
        expr.inferredType = resultType;
        return resultType;
      }
      case 'Var': {
        if (locals.has(expr.name)) {
          const t = locals.get(expr.name).varType;
          expr.inferredType = t;
          return t;
        }
        if (states.has(expr.name)) {
          if (deps) deps.add(expr.name);
          const t = states.get(expr.name).varType;
          expr.inferredType = t;
          return t;
        }
        throw err(`Undefined variable '${expr.name}'`, expr, 'V0320');
      }
      case 'PreviewExpr': {
        const target = functions.get(expr.fnName);
        if (!target) {
          throw err(`Undefined function '${expr.fnName}' in preview`, expr, 'V0321');
        }
        if (expr.args.length !== target.params.length) {
          throw err(`Function '${expr.fnName}' expects ${target.params.length} args, got ${expr.args.length}`, expr, 'V0323');
        }
        for (let i = 0; i < expr.args.length; i++) {
          const argType = checkExpr(expr.args[i], locals, deps, calledFns, target.params[i].varType);
          if (argType !== target.params[i].varType) {
            throw err(`Arg ${i + 1} of '${expr.name || expr.fnName}' expects ${target.params[i].varType}, got ${argType}`, expr, 'V0324');
          }
        }
        expr.inferredType = 'bool';
        return 'bool';
      }
      case 'Call': {
        if (expr.name === 'to_f64') {
          if (expr.args.length !== 1) throw err(`to_f64() expects 1 argument`, expr);
          const at = checkExpr(expr.args[0], locals, deps, calledFns);
          if (at !== 'i32') throw err(`to_f64() expects i32, got ${at}`, expr);
          expr.inferredType = 'f64';
          return 'f64';
        }
        if (expr.name === 'to_i32') {
          if (expr.args.length !== 1) throw err(`to_i32() expects 1 argument`, expr);
          const at = checkExpr(expr.args[0], locals, deps, calledFns);
          if (at !== 'f64') throw err(`to_i32() expects f64, got ${at}`, expr);
          expr.inferredType = 'i32';
          return 'i32';
        }
        if (expr.name === 'str_len') {
          if (expr.args.length !== 1) throw err(`str_len() expects 1 argument`, expr);
          const at = checkExpr(expr.args[0], locals, deps, calledFns);
          if (at !== 'str') throw err(`str_len() expects str, got ${at}`, expr);
          expr.inferredType = 'i32';
          return 'i32';
        }
        if (expr.name === 'to_str') {
          if (expr.args.length !== 1) throw err(`to_str() expects 1 argument`, expr);
          const at = checkExpr(expr.args[0], locals, deps, calledFns);
          if (!['i32', 'f64', 'bool', 'str'].includes(at)) throw err(`to_str() cannot convert ${at}`, expr);
          expr.argType = at;
          expr.inferredType = 'str';
          return 'str';
        }
        if (expr.name === 'abs_i32' || expr.name === 'abs_f64' || expr.name === 'sqrt_f64') {
          if (expr.args.length !== 1) throw err(`${expr.name}() expects 1 argument`, expr);
          const expected = expr.name === 'abs_i32' ? 'i32' : 'f64';
          const at = checkExpr(expr.args[0], locals, deps, calledFns, expected);
          if (at !== expected) throw err(`${expr.name}() expects ${expected}, got ${at}`, expr);
          expr.inferredType = expected;
          return expected;
        }
        if (expr.name === 'min_i32' || expr.name === 'max_i32') {
          if (expr.args.length !== 2) throw err(`${expr.name}() expects 2 arguments`, expr);
          for (const a of expr.args) {
            const at = checkExpr(a, locals, deps, calledFns, 'i32');
            if (at !== 'i32') throw err(`${expr.name}() expects i32, got ${at}`, expr);
          }
          expr.inferredType = 'i32';
          return 'i32';
        }
        if (expr.name === 'current_route') {
          if (expr.args.length !== 0) throw err(`current_route() takes 0 arguments`, expr);
          expr.inferredType = 'str';
          if (deps) deps.add('__route__');
          return 'str';
        }
        if (expr.name === 'can_undo' || expr.name === 'can_redo') {
          if (!historyEnabled) {
            throw err(`${expr.name}() requires 'history limit N' declaration`, expr, 'V0325');
          }
          if (expr.args.length !== 0) throw err(`${expr.name}() takes 0 arguments`, expr);
          expr.inferredType = 'bool';
          if (deps) deps.add('__history__');
          return 'bool';
        }
        const target = functions.get(expr.name) || externs.get(expr.name);
        if (!target) {
          throw err(`Undefined function '${expr.name}'`, expr, 'V0321');
        }
        if (target.returnType === 'void') {
          throw err(`Void function '${expr.name}' cannot be used in expression`, expr, 'V0322');
        }
        if (expr.args.length !== target.params.length) {
          throw err(`Function '${expr.name}' expects ${target.params.length} args, got ${expr.args.length}`, expr, 'V0323');
        }
        for (let i = 0; i < expr.args.length; i++) {
          const argType = checkExpr(expr.args[i], locals, deps, calledFns, target.params[i].varType);
          if (argType !== target.params[i].varType) {
            throw err(`Arg ${i + 1} of '${expr.name}' expects ${target.params[i].varType}, got ${argType}`, expr, 'V0324');
          }
        }
        if (calledFns && functions.has(expr.name)) calledFns.add(expr.name);
        expr.isExtern = externs.has(expr.name);
        expr.inferredType = target.returnType;
        return target.returnType;
      }
      case 'StructLit': {
        const stDef = structs.get(expr.name);
        if (!stDef) {
          throw err(`Undefined struct '${expr.name}'`, expr, 'V0330');
        }
        const seen = new Set();
        for (const f of expr.fields) {
          const fDef = stDef.fields.get(f.name);
          if (!fDef) {
            throw err(`Unknown field '${f.name}' on struct '${expr.name}'`, expr, 'V0331');
          }
          const ft = checkExpr(f.value, locals, deps, calledFns);
          if (ft !== fDef.varType) {
            throw err(`Field '${f.name}' expects ${fDef.varType}, got ${ft}`, expr, 'V0332');
          }
          seen.add(f.name);
        }
        if (seen.size !== stDef.fields.size) {
          throw err(`Incomplete struct literal for '${expr.name}'`, expr, 'V0333');
        }
        expr.structDef = stDef;
        expr.inferredType = expr.name;
        return expr.name;
      }
      case 'FieldAccess': {
        // Resolve Enum.Variant literals cleanly
        if (expr.object.kind === 'Var' && !locals.has(expr.object.name) && !states.has(expr.object.name) && enums.has(expr.object.name)) {
          const enumDef = enums.get(expr.object.name);
          if (!enumDef.variants.has(expr.field)) {
            throw err(`Enum '${enumDef.name}' has no variant '${expr.field}'`, expr, 'V0313');
          }
          expr.isEnumVariant = true;
          expr.enumTag = enumDef.variants.get(expr.field);
          expr.inferredType = enumDef.name;
          return enumDef.name;
        }
        const objType = checkExpr(expr.object, locals, deps, calledFns);
        const stDef = structs.get(objType);
        if (!stDef) {
          throw err(`Type '${objType}' is not a struct`, expr, 'V0334');
        }
        const fDef = stDef.fields.get(expr.field);
        if (!fDef) {
          throw err(`Struct '${objType}' has no field '${expr.field}'`, expr, 'V0335');
        }
        expr.fieldDef = fDef;
        expr.inferredType = fDef.varType;
        return fDef.varType;
      }
      case 'Index': {
        const objType = checkExpr(expr.object, locals, deps, calledFns);
        if (!isListType(objType)) {
          throw err(`Cannot index into non-list type '${objType}'`, expr, 'V0340');
        }
        const idxType = checkExpr(expr.index, locals, deps, calledFns);
        if (idxType !== 'i32') {
          throw err(`List index must be i32, got ${idxType}`, expr, 'V0341');
        }
        const elemT = listElemType(objType);
        expr.inferredType = elemT;
        return elemT;
      }
      case 'MethodCall': {
        const objType = checkExpr(expr.object, locals, deps, calledFns);
        if (isMapType(objType)) {
          const [kT, vT] = mapTypes(objType);
          expr.objectType = objType;
          if (expr.method === 'len') {
            if (expr.args.length !== 0) throw err(`len() takes 0 arguments`, expr);
            expr.inferredType = 'i32';
            return 'i32';
          }
          if (expr.method === 'has') {
            if (expr.args.length !== 1) throw err(`has() takes 1 argument`, expr);
            const kt = checkExpr(expr.args[0], locals, deps, calledFns, kT);
            if (kt !== kT) throw err(`has() key must be ${kT}, got ${kt}`, expr);
            expr.inferredType = 'bool';
            return 'bool';
          }
          if (expr.method === 'get') {
            if (expr.args.length !== 1) throw err(`get() takes 1 argument`, expr);
            const kt = checkExpr(expr.args[0], locals, deps, calledFns, kT);
            if (kt !== kT) throw err(`get() key must be ${kT}, got ${kt}`, expr);
            expr.inferredType = `Option<${vT}>`;
            return expr.inferredType;
          }
          throw err(`Unknown Map method '${expr.method}'`, expr, 'V0343');
        }
        if (!isListType(objType)) {
          throw err(`Type '${objType}' has no methods`, expr, 'V0342');
        }
        const elemT = listElemType(objType);
        if (expr.method === 'len') {
          if (expr.args.length !== 0) throw err(`len() takes 0 arguments`, expr);
          expr.inferredType = 'i32';
          return 'i32';
        }
        if (expr.method === 'get') {
          if (expr.args.length !== 1) throw err(`get() takes 1 argument`, expr);
          const at = checkExpr(expr.args[0], locals, deps, calledFns);
          if (at !== 'i32') throw err(`get() index must be i32, got ${at}`, expr);
          expr.inferredType = elemT;
          return elemT;
        }
        if (expr.method === 'pop') {
          if (expr.args.length !== 0) throw err(`pop() takes 0 arguments`, expr);
          expr.inferredType = elemT;
          return elemT;
        }
        throw err(`Method '${expr.method}' cannot be used in expression (or does not exist on ${objType})`, expr, 'V0343');
      }
      case 'Unary': {
        const t = checkExpr(expr.expr, locals, deps, calledFns);
        if (expr.op === '-' && t !== 'i32' && t !== 'f64') {
          throw err(`Unary '-' requires i32 or f64, got ${t}`, expr, 'V0350');
        }
        if (expr.op === '!' && t !== 'bool') {
          throw err(`Unary '!' requires bool, got ${t}`, expr, 'V0350');
        }
        expr.inferredType = t;
        return t;
      }
      case 'Binary': {
        const lt = checkExpr(expr.left, locals, deps, calledFns);
        const rt = checkExpr(expr.right, locals, deps, calledFns);
        if (lt !== rt) {
          throw err(`Type mismatch in '${expr.op}' (${lt} vs ${rt})`, expr, 'V0351');
        }
        if (expr.op === '+' && lt === 'str') {
          expr.inferredType = 'str';
          return 'str';
        }
        if (['+', '-', '*', '/', '%'].includes(expr.op)) {
          if (lt !== 'i32' && lt !== 'f64') {
            throw err(`Operator '${expr.op}' requires i32 or f64, got ${lt}`, expr, 'V0352');
          }
          if (expr.op === '%' && lt === 'f64') {
            throw err(`Operator '%' is only supported for i32`, expr, 'V0352');
          }
          expr.inferredType = lt;
          return lt;
        }
        if (expr.op === '&&' || expr.op === '||') {
          if (lt !== 'bool') {
            throw err(`Logical operator '${expr.op}' requires bool, got ${lt}`, expr, 'V0353');
          }
          expr.inferredType = 'bool';
          return 'bool';
        }
        expr.inferredType = 'bool';
        return 'bool';
      }
      default:
        throw err(`Unknown expr kind ${expr.kind}`, expr, 'V0399');
    }
  };

  const fnReadStates = new Map();    // fnName -> Set<stateName>
  const fnCallGraph = new Map();     // fnName -> Set<calleeFnName>
  const fnMutatedStates = new Map(); // fnName -> Set<stateName>

  const checkBlock = (stmts, locals, currentFn, reads, callees, writes) => {
    for (const stmt of stmts) {
      if (stmt.kind === 'Let') {
        if (locals.has(stmt.name)) {
          throw err(`Duplicate local '${stmt.name}'`, stmt, 'V0360');
        }
        const t = checkExpr(stmt.expr, locals, reads, callees, stmt.varType);
        if (t !== stmt.varType) {
          throw err(`Cannot assign ${t} to ${stmt.varType} '${stmt.name}'`, stmt, 'V0361');
        }
        locals.set(stmt.name, { varType: stmt.varType, idx: locals.size });
      } else if (stmt.kind === 'Assign') {
        const expectedT = locals.has(stmt.name)
          ? locals.get(stmt.name).varType
          : states.has(stmt.name) ? states.get(stmt.name).varType : null;
        const t = checkExpr(stmt.expr, locals, reads, callees, expectedT);
        if (locals.has(stmt.name)) {
          const target = locals.get(stmt.name);
          if (t !== target.varType) {
            throw err(`Type mismatch assigning ${t} to '${stmt.name}' (${target.varType})`, stmt, 'V0362');
          }
        } else if (states.has(stmt.name)) {
          const target = states.get(stmt.name);
          if (t !== target.varType) {
            throw err(`Type mismatch assigning ${t} to state '${stmt.name}' (${target.varType})`, stmt, 'V0362');
          }
          writes.add(stmt.name);
        } else {
          throw err(`Undefined variable '${stmt.name}'`, stmt, 'V0320');
        }
      } else if (stmt.kind === 'FieldAssign') {
        let objType = null;
        const isLocal = locals.has(stmt.objectName);
        if (isLocal) objType = locals.get(stmt.objectName).varType;
        else if (states.has(stmt.objectName)) objType = states.get(stmt.objectName).varType;
        else throw err(`Undefined variable '${stmt.objectName}'`, stmt, 'V0320');
        const stDef = structs.get(objType);
        if (!stDef) throw err(`Type '${objType}' is not a struct`, stmt, 'V0334');
        const fDef = stDef.fields.get(stmt.field);
        if (!fDef) throw err(`Struct '${objType}' has no field '${stmt.field}'`, stmt, 'V0335');
        const vt = checkExpr(stmt.expr, locals, reads, callees);
        if (vt !== fDef.varType) throw err(`Field '${stmt.field}' expects ${fDef.varType}, got ${vt}`, stmt, 'V0332');
        stmt.fieldDef = fDef;
        if (!isLocal) {
          writes.add(stmt.objectName);
        } else {
          // D10 fix: local alias of a struct might point into a state holding that struct type
          for (const stName of structTypeToStates.get(objType) || []) {
            writes.add(stName);
          }
        }
      } else if (stmt.kind === 'IndexFieldAssign') {
        let objType = null;
        const isLocal = locals.has(stmt.objectName);
        if (isLocal) objType = locals.get(stmt.objectName).varType;
        else if (states.has(stmt.objectName)) objType = states.get(stmt.objectName).varType;
        else throw err(`Undefined variable '${stmt.objectName}'`, stmt, 'V0320');
        if (!isListType(objType)) throw err(`Cannot index non-list '${stmt.objectName}'`, stmt, 'V0340');
        const elemT = listElemType(objType);
        const stDef = structs.get(elemT);
        if (!stDef) throw err(`List element type '${elemT}' is not a struct`, stmt, 'V0334');
        const fDef = stDef.fields.get(stmt.field);
        if (!fDef) throw err(`Struct '${elemT}' has no field '${stmt.field}'`, stmt, 'V0335');
        const it = checkExpr(stmt.index, locals, reads, callees);
        if (it !== 'i32') throw err(`Index must be i32, got ${it}`, stmt, 'V0341');
        const vt = checkExpr(stmt.expr, locals, reads, callees);
        if (vt !== fDef.varType) throw err(`Field '${stmt.field}' expects ${fDef.varType}, got ${vt}`, stmt, 'V0332');
        stmt.fieldDef = fDef;
        stmt.isState = states.has(stmt.objectName);
        if (stmt.isState) writes.add(stmt.objectName);
      } else if (stmt.kind === 'MethodStmt') {
        let targetType = null;
        const isLocal = locals.has(stmt.objectName);
        if (isLocal) targetType = locals.get(stmt.objectName).varType;
        else if (states.has(stmt.objectName)) targetType = states.get(stmt.objectName).varType;
        else throw err(`Undefined variable '${stmt.objectName}'`, stmt, 'V0320');

        if (isMapType(targetType)) {
          const [kT, vT] = mapTypes(targetType);
          stmt.objectType = targetType;
          if (stmt.method === 'set') {
            if (stmt.args.length !== 2) throw err(`Map.set() expects 2 arguments`, stmt);
            const kt = checkExpr(stmt.args[0], locals, reads, callees, kT);
            const vt = checkExpr(stmt.args[1], locals, reads, callees, vT);
            if (kt !== kT || vt !== vT) throw err(`Map.set() expects (${kT}, ${vT})`, stmt);
          } else if (stmt.method === 'clear') {
            if (stmt.args.length !== 0) throw err(`Map.clear() expects 0 arguments`, stmt);
          } else {
            throw err(`Unknown Map method '${stmt.method}'`, stmt, 'V0343');
          }
          if (!isLocal) writes.add(stmt.objectName);
          continue;
        }
        if (!isListType(targetType)) {
          throw err(`Type '${targetType}' does not support method '${stmt.method}'`, stmt, 'V0342');
        }
        stmt.objectType = targetType;
        const elemT = listElemType(targetType);
        if (stmt.method === 'push') {
          if (stmt.args.length !== 1) throw err(`push() expects 1 argument`, stmt);
          const at = checkExpr(stmt.args[0], locals, reads, callees);
          if (at !== elemT) throw err(`push() expects ${elemT}, got ${at}`, stmt);
        } else if (stmt.method === 'pop' || stmt.method === 'clear') {
          if (stmt.args.length !== 0) throw err(`${stmt.method}() expects 0 arguments`, stmt);
        } else if (stmt.method === 'remove') {
          if (stmt.args.length !== 1) throw err(`remove() expects 1 argument`, stmt);
          const at = checkExpr(stmt.args[0], locals, reads, callees);
          if (at !== 'i32') throw err(`remove() index must be i32, got ${at}`, stmt);
        } else if (stmt.method === 'set') {
          if (stmt.args.length !== 2) throw err(`set() expects 2 arguments`, stmt);
          const it = checkExpr(stmt.args[0], locals, reads, callees);
          const vt = checkExpr(stmt.args[1], locals, reads, callees);
          if (it !== 'i32') throw err(`set() index must be i32, got ${it}`, stmt);
          if (vt !== elemT) throw err(`set() value must be ${elemT}, got ${vt}`, stmt);
        } else {
          throw err(`Unknown list method '${stmt.method}'`, stmt, 'V0343');
        }
        if (!isLocal && LIST_MUTATORS.has(stmt.method)) {
          writes.add(stmt.objectName);
        }
      } else if (stmt.kind === 'CallStmt') {
        if (stmt.name === 'navigate') {
          if (stmt.args.length !== 1) throw err(`navigate(path) expects 1 argument`, stmt, 'V0323');
          const pt = checkExpr(stmt.args[0], locals, reads, callees, 'str');
          if (pt !== 'str') throw err(`navigate() path must be str`, stmt, 'V0324');
          stmt.isNavigate = true;
          continue;
        }
        if (stmt.name === 'fetch_text') {
          if (stmt.args.length !== 2 || stmt.args[1].kind !== 'Var') {
            throw err(`fetch_text(url, callback) expects (str, fn_name)`, stmt, 'V0323');
          }
          const ut = checkExpr(stmt.args[0], locals, reads, callees, 'str');
          if (ut !== 'str') throw err(`fetch_text() url must be str, got ${ut}`, stmt, 'V0324');
          const cb = functions.get(stmt.args[1].name);
          if (!cb || cb.params.length !== 1 || cb.params[0].varType !== 'Result<str,str>') {
            throw err(`fetch_text() callback '${stmt.args[1].name}' must take (Result<str,str>)`, stmt, 'V0324');
          }
          stmt.isFetch = true;
          continue;
        }
        if (stmt.name === 'after' || stmt.name === 'every') {
          if (stmt.args.length !== 2 || stmt.args[1].kind !== 'Var') {
            throw err(`${stmt.name}(ms, fn_name) expects (i32, fn_name)`, stmt, 'V0323');
          }
          const msT = checkExpr(stmt.args[0], locals, reads, callees, 'i32');
          if (msT !== 'i32') throw err(`${stmt.name}() delay must be i32`, stmt, 'V0324');
          const cb = functions.get(stmt.args[1].name);
          if (!cb || cb.params.length !== 0) {
            throw err(`${stmt.name}() callback '${stmt.args[1].name}' must take 0 args`, stmt, 'V0324');
          }
          stmt.isTimer = true;
          continue;
        }
        const target = functions.get(stmt.name) || externs.get(stmt.name);
        if (!target) {
          throw err(`Undefined function '${stmt.name}'`, stmt, 'V0321');
        }
        if (stmt.args.length !== target.params.length) {
          throw err(`Function '${stmt.name}' expects ${target.params.length} args, got ${stmt.args.length}`, stmt, 'V0323');
        }
        for (let i = 0; i < stmt.args.length; i++) {
          const argType = checkExpr(stmt.args[i], locals, reads, callees, target.params[i].varType);
          if (argType !== target.params[i].varType) {
            throw err(`Arg ${i + 1} of '${stmt.name}' expects ${target.params[i].varType}, got ${argType}`, stmt, 'V0324');
          }
        }
        stmt.isExtern = externs.has(stmt.name);
        if (!stmt.isExtern) callees.add(stmt.name);
      } else if (stmt.kind === 'If') {
        const ct = checkExpr(stmt.cond, locals, reads, callees);
        if (ct !== 'bool') {
          throw err(`'if' condition must be bool, got ${ct}`, stmt, 'V0310');
        }
        checkBlock(stmt.thenBranch, locals, currentFn, reads, callees, writes);
        if (stmt.elseBranch) checkBlock(stmt.elseBranch, locals, currentFn, reads, callees, writes);
      } else if (stmt.kind === 'While') {
        const ct = checkExpr(stmt.cond, locals, reads, callees);
        if (ct !== 'bool') {
          throw err(`'while' condition must be bool, got ${ct}`, stmt, 'V0310');
        }
        checkBlock(stmt.body, locals, currentFn, reads, callees, writes);
      } else if (stmt.kind === 'ForStmt') {
        const listType = checkExpr(stmt.listExpr, locals, reads, callees);
        if (!isListType(listType)) {
          throw err(`'for' requires a List<T>, got ${listType}`, stmt, 'V0344');
        }
        const elemT = listElemType(listType);
        stmt.elemType = elemT;
        // Allocate hidden locals for listPtr, len, idx + visible item local
        const idxLocal = locals.size;
        locals.set(`__for_idx_${idxLocal}`, { varType: 'i32', idx: idxLocal, internal: true });
        const lenLocal = locals.size;
        locals.set(`__for_len_${lenLocal}`, { varType: 'i32', idx: lenLocal, internal: true });
        const ptrLocal = locals.size;
        locals.set(`__for_ptr_${ptrLocal}`, { varType: 'i32', idx: ptrLocal, internal: true });
        const itemIdx = locals.size;
        stmt.idxLocal = idxLocal;
        stmt.lenLocal = lenLocal;
        stmt.ptrLocal = ptrLocal;
        stmt.itemLocal = itemIdx;
        // Shadow check: allow item name within the block
        const prev = locals.get(stmt.itemName);
        locals.set(stmt.itemName, { varType: elemT, idx: itemIdx });
        stmt.loopLocals = new Map(locals);
        checkBlock(stmt.body, locals, currentFn, reads, callees, writes);
        if (prev) locals.set(stmt.itemName, prev);
        else locals.delete(stmt.itemName);
        // Keep a placeholder so locals.size stays aligned with assigned indices
        locals.set(`__for_item_${itemIdx}`, { varType: elemT, idx: itemIdx, internal: true });
      } else if (stmt.kind === 'Spawn') {
        const workerFn = functions.get(stmt.fnName);
        if (!workerFn || !workerFn.isWorker) {
          throw err(`spawn target '${stmt.fnName}' must be a 'worker fn'`, stmt, 'V0391');
        }
        const cbFn = functions.get(stmt.callbackName);
        if (!cbFn) {
          throw err(`spawn callback '${stmt.callbackName}' not found`, stmt, 'V0391');
        }
        if (stmt.args.length !== workerFn.params.length) {
          throw err(`worker fn '${stmt.fnName}' expects ${workerFn.params.length} args`, stmt, 'V0391');
        }
        for (let i = 0; i < stmt.args.length; i++) {
          const at = checkExpr(stmt.args[i], locals, reads, callees, workerFn.params[i].varType);
          if (at !== workerFn.params[i].varType) {
            throw err(`Arg ${i + 1} of '${stmt.fnName}' expects ${workerFn.params[i].varType}, got ${at}`, stmt, 'V0391');
          }
        }
        if (cbFn.params.length !== 1 || cbFn.params[0].varType !== workerFn.returnType) {
          throw err(`Callback '${stmt.callbackName}' must take (${workerFn.returnType})`, stmt, 'V0391');
        }
      } else if (stmt.kind === 'Assert') {
        const ct = checkExpr(stmt.expr, locals, reads, callees);
        if (ct !== 'bool') {
          throw err(`'assert' condition must be bool, got ${ct}`, stmt, 'V0365');
        }
      } else if (stmt.kind === 'Return') {
        if (currentFn.returnType === 'void') {
          if (stmt.expr) {
            throw err(`Void function '${currentFn.name}' cannot return a value`, stmt, 'V0363');
          }
        } else {
          if (!stmt.expr) {
            throw err(`Function '${currentFn.name}' must return ${currentFn.returnType}`, stmt, 'V0363');
          }
          const rt = checkExpr(stmt.expr, locals, reads, callees, currentFn.returnType);
          if (rt !== currentFn.returnType) {
            throw err(`Return type mismatch: expected ${currentFn.returnType}, got ${rt}`, stmt, 'V0364');
          }
        }
      }
    }
  };

  const fnLocalsMap = new Map();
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
        throw err(`worker fn '${fn.name}' must be pure and cannot access state '${bad}'`, fn, 'V0390');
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
        throw err(`worker fn '${fn.name}' cannot transitively access state '${bad}'`, fn, 'V0390');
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
    if (!st) throw err(`Cannot persist unknown state '${p.stateName}'`, p, 'V0401');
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
    if (!p) throw err(`Cannot migrate non-persisted state '${m.stateName}'`, m, 'V0403');
    if (m.fromVer < 1 || m.toVer <= m.fromVer || m.toVer > p.version) {
      throw err(`Invalid migration ${m.fromVer} -> ${m.toVer} for '${m.stateName}' (current version ${p.version})`, m, 'V0404');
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
      throw err(`Persisted state '${p.stateName}' is at version ${p.version} without a 'migrate ${p.stateName} ... -> ${p.version}' block`, p, 'V0405');
    }
  }

  // 3d. Validate agent actions (I18)
  const agentActions = [];
  for (const act of program.agentActions || []) {
    const fn = functions.get(act.fnName);
    if (!fn) throw err(`Agent action references unknown function '${act.fnName}'`, act, 'V0402');
    if (fn.params.length !== act.params.length) {
      throw err(`Agent action '${act.fnName}' param count mismatch`, act, 'V0402');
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
      throw err(`Invariant '${inv.message}' must evaluate to bool, got ${t}`, inv, 'V0370');
    }
    const msgRef = internLenString(inv.message);
    invariants.push({ id: i, message: inv.message, msgRef, expr: inv.expr, deps, line: inv.line });
  }

  // 4. Expand reusable components inline in view (including local component state & fns!)
  let compInstanceCounter = 0;
  const substStmts = (stmts, bindings) => stmts.map((s) => {
    const c = structuredClone(s);
    if (c.expr) c.expr = substExpr(c.expr, bindings);
    if (c.cond) c.cond = substExpr(c.cond, bindings);
    if (c.listExpr) c.listExpr = substExpr(c.listExpr, bindings);
    if (c.args) c.args = c.args.map((a) => substExpr(a, bindings));
    if (c.name && bindings.has(c.name) && bindings.get(c.name).kind === 'Var') c.name = bindings.get(c.name).name;
    if (c.objectName && bindings.has(c.objectName) && bindings.get(c.objectName).kind === 'Var') c.objectName = bindings.get(c.objectName).name;
    if (c.thenBranch) c.thenBranch = substStmts(c.thenBranch, bindings);
    if (c.elseBranch) c.elseBranch = substStmts(c.elseBranch, bindings);
    if (c.body) c.body = substStmts(c.body, bindings);
    return c;
  });
  const substExpr = (expr, bindings) => {
    if (!expr) return expr;
    switch (expr.kind) {
      case 'Var':
        return bindings.has(expr.name) ? structuredClone(bindings.get(expr.name)) : { ...expr };
      case 'Unary':
        return { ...expr, expr: substExpr(expr.expr, bindings) };
      case 'Binary':
        return { ...expr, left: substExpr(expr.left, bindings), right: substExpr(expr.right, bindings) };
      case 'IfExpr':
        return {
          ...expr,
          cond: substExpr(expr.cond, bindings),
          thenExpr: substExpr(expr.thenExpr, bindings),
          elseExpr: substExpr(expr.elseExpr, bindings)
        };
      case 'MatchExpr':
        return {
          ...expr,
          subject: substExpr(expr.subject, bindings),
          arms: expr.arms.map((a) => ({ ...a, body: substExpr(a.body, bindings) }))
        };
      case 'Call':
        return { ...expr, args: expr.args.map((a) => substExpr(a, bindings)) };
      case 'MethodCall':
        return { ...expr, object: substExpr(expr.object, bindings), args: expr.args.map((a) => substExpr(a, bindings)) };
      case 'Index':
        return { ...expr, object: substExpr(expr.object, bindings), index: substExpr(expr.index, bindings) };
      case 'FieldAccess':
        return { ...expr, object: substExpr(expr.object, bindings) };
      case 'StructLit':
        return { ...expr, fields: expr.fields.map((f) => ({ ...f, value: substExpr(f.value, bindings) })) };
      case 'InterpExpr':
        return { ...expr, expr: substExpr(expr.expr, bindings) };
      default:
        return { ...expr };
    }
  };

  const expandUi = (node, stack = new Set()) => {
    if (node.kind === 'ReactiveText') {
      return { ...node, expr: substExpr(node.expr, new Map()) };
    }
    if (node.kind === 'Element' && components.has(node.tag)) {
      if (stack.has(node.tag)) {
        throw err(`Recursive component '${node.tag}' is not supported`, node, 'V0380');
      }
      const comp = components.get(node.tag);
      const instId = compInstanceCounter++;
      const bindings = new Map();
      for (const p of comp.params) {
        const attr = node.attrs.find((a) => a.key === p.name);
        if (!attr) {
          throw err(`Component '${comp.name}' missing prop '${p.name}'`, node, 'V0381');
        }
        if (attr.kind === 'string') {
          bindings.set(p.name, { kind: 'StrLit', value: attr.value, line: attr.line, col: attr.col });
        } else if (attr.kind === 'expr') {
          bindings.set(p.name, attr.expr);
        } else {
          throw err(`Invalid prop '${p.name}' for component '${comp.name}'`, attr, 'V0382');
        }
      }
      // Instantiate component-local states & functions with unique mangled names
      for (const lst of comp.localStates || []) {
        const mangled = `__c${instId}_${lst.name}`;
        bindings.set(lst.name, { kind: 'Var', name: mangled, line: lst.line, col: lst.col });
        const initVal = evalConstExpr(lst.init, lst.varType, internLenString, enums, err);
        states.set(mangled, { name: mangled, varType: lst.varType, initVal, initItems: null, noHistory: false, globalIdx: globalIdx++ });
      }
      for (const lfn of comp.localFns || []) {
        const mangled = `__c${instId}_${lfn.name}`;
        bindings.set(lfn.name, { kind: 'Var', name: mangled, line: lfn.line, col: lfn.col });
      }
      for (const lfn of comp.localFns || []) {
        const mangled = `__c${instId}_${lfn.name}`;
        const fnCopy = { ...lfn, name: mangled, body: substStmts(lfn.body, bindings) };
        functions.set(mangled, fnCopy);
        const locals = new Map();
        for (const p of fnCopy.params) locals.set(p.name, { varType: p.varType, idx: locals.size });
        const r = new Set(), c = new Set(), w = new Set();
        checkBlock(fnCopy.body, locals, fnCopy, r, c, w);
        fnLocalsMap.set(mangled, locals);
        fnReadStates.set(mangled, r);
        fnCallGraph.set(mangled, c);
        fnMutatedStates.set(mangled, w);
      }
      const nextStack = new Set(stack);
      nextStack.add(node.tag);
      const substUi = (n) => {
        if (n.kind === 'ReactiveText') return { ...n, expr: substExpr(n.expr, bindings) };
        if (n.kind === 'UiIf') {
          return { ...n, cond: substExpr(n.cond, bindings), children: n.children.flatMap(substUi) };
        }
        if (n.kind === 'UiFor') {
          return {
            ...n,
            listExpr: substExpr(n.listExpr, bindings),
            children: n.children.flatMap(substUi)
          };
        }
        if (n.kind === 'Element') {
          const newAttrs = n.attrs.map((a) => {
            if (a.kind === 'expr') return { ...a, expr: substExpr(a.expr, bindings) };
            if (a.kind === 'handler') {
              const fnName = bindings.has(a.value) && bindings.get(a.value).kind === 'Var'
                ? bindings.get(a.value).name
                : a.value;
              return { ...a, value: fnName, args: (a.args || []).map((ag) => substExpr(ag, bindings)) };
            }
            return { ...a };
          });
          const expanded = { ...n, attrs: newAttrs, children: n.children.flatMap(substUi) };
          return expandUi(expanded, nextStack);
        }
        return { ...n };
      };
      return comp.body.flatMap(substUi);
    }
    if (node.kind === 'Element' || node.kind === 'UiIf' || node.kind === 'UiFor') {
      return { ...node, children: node.children.flatMap((c) => expandUi(c, stack)) };
    }
    return node;
  };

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
        throw err(`Reactive expression cannot be ${t}`, node, 'V0385');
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
        throw err(`UI 'if' condition must be bool, got ${t}`, node, 'V0310');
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
        throw err(`'for' in view requires a List<T>, got ${listType}`, node, 'V0344');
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
            throw err(`'key' expression must be i32, str, or bool, got ${kt}`, node, 'V0387');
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
            throw err(`Attribute expression cannot be ${t}`, attr, 'V0385');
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
              throw err(`Handler '${attr.value}' requires 'history limit N' declaration`, attr, 'V0325');
            }
            attr.isBuiltinHistory = true;
            continue;
          }
          const fn = functions.get(attr.value);
          if (!fn) {
            throw err(`Unknown handler function '${attr.value}'`, attr, 'V0321');
          }
          const args = attr.args || [];
          if (attr.key === 'on_input') {
            if (fn.params.length !== 1 || fn.params[0].varType !== 'str') {
              throw err(`on_input handler '${fn.name}' must take (str)`, attr, 'V0324');
            }
          } else {
            if (args.length !== fn.params.length) {
              throw err(`Handler '${fn.name}' expects ${fn.params.length} args, got ${args.length}`, attr, 'V0323');
            }
            for (let i = 0; i < args.length; i++) {
              const at = checkExpr(args[i], uiLocals);
              if (at !== fn.params[i].varType) {
                throw err(`Handler arg ${i + 1} expects ${fn.params[i].varType}, got ${at}`, attr, 'V0324');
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

function measureUiDepth(nodes) {
  let max = 1;
  const walk = (n, d) => {
    if (d > max) max = d;
    if (n.kind === 'Element' || n.kind === 'UiIf') {
      for (const c of n.children) walk(c, d + 1);
    }
  };
  for (const n of nodes) walk(n, 1);
  return max;
}

function evalConstExpr(expr, expectedType, internLenString, enums, err) {
  if (expr.kind === 'IntLit' && expectedType === 'i32') return expr.value | 0;
  if (expr.kind === 'FloatLit' && expectedType === 'f64') return expr.value;
  if (expr.kind === 'IntLit' && expectedType === 'f64') return expr.value;
  if (expr.kind === 'BoolLit' && expectedType === 'bool') return expr.value ? 1 : 0;
  if (expr.kind === 'StrLit' && expectedType === 'str') return internLenString(expr.value).offset;
  if (
    expr.kind === 'FieldAccess' &&
    expr.object.kind === 'Var' &&
    enums.has(expectedType) &&
    expr.object.name === expectedType
  ) {
    const enumDef = enums.get(expectedType);
    if (!enumDef.variants.has(expr.field)) {
      throw err(`Enum '${expectedType}' has no variant '${expr.field}'`, expr, 'V0313');
    }
    return enumDef.variants.get(expr.field);
  }
  if (expr.kind === 'Unary' && expr.op === '-' && expr.expr.kind === 'IntLit' && expectedType === 'i32') {
    return -expr.expr.value | 0;
  }
  if (expr.kind === 'Unary' && expr.op === '-' && (expr.expr.kind === 'FloatLit' || expr.expr.kind === 'IntLit') && expectedType === 'f64') {
    return -expr.expr.value;
  }
  throw err(`State initializer must be a constant ${expectedType} literal`, expr, 'V0305');
}
