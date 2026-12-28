import {
  isListType, listElemType,
  isMapType, mapTypes,
  isOptionType, optionInnerType,
  isResultType, resultTypes,
  isFnType, parseFnType, formatFnType
} from '../types.mjs';

const LIST_MUTATORS = new Set(['push', 'pop', 'set', 'remove', 'clear']);

export function createTypeChecker({
  states, functions, externs, structs, enums,
  historyEnabled, structTypeToStates,
  fnLocalsMap, fnReadStates, fnCallGraph, fnMutatedStates,
  internLenString, err
}) {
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
        if (functions.has(expr.name)) {
          const fn = functions.get(expr.name);
          const fType = formatFnType(fn.params.map((p) => p.varType), fn.returnType);
          expr.isFnRef = true;
          expr.fnRef = fn;
          expr.inferredType = fType;
          return fType;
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
        // Indirect call through a function-typed local or state (`fn(T)->R`)
        const fnVarType = locals.has(expr.name)
          ? locals.get(expr.name).varType
          : (states.has(expr.name) ? states.get(expr.name).varType : null);
        if (fnVarType && isFnType(fnVarType)) {
          if (states.has(expr.name) && deps) deps.add(expr.name);
          const sig = parseFnType(fnVarType);
          if (sig.returnType === 'void') {
            throw err(`Void function '${expr.name}' cannot be used in expression`, expr, 'V0322');
          }
          if (expr.args.length !== sig.params.length) {
            throw err(`Function '${expr.name}' expects ${sig.params.length} args, got ${expr.args.length}`, expr, 'V0323');
          }
          for (let i = 0; i < expr.args.length; i++) {
            const argType = checkExpr(expr.args[i], locals, deps, calledFns, sig.params[i]);
            if (argType !== sig.params[i]) {
              throw err(`Arg ${i + 1} of '${expr.name}' expects ${sig.params[i]}, got ${argType}`, expr, 'V0324');
            }
          }
          expr.isIndirectCall = true;
          expr.fnType = fnVarType;
          expr.inferredType = sig.returnType;
          return sig.returnType;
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
        if (['map', 'filter', 'any', 'all', 'count', 'find'].includes(expr.method)) {
          if (expr.args.length !== 1 || expr.args[0].kind !== 'Lambda') {
            throw err(`${expr.method}() expects a single lambda argument (x) => expr`, expr, 'V0344');
          }
          const lam = expr.args[0];
          const paramName = lam.params[0];
          const srcLocal = locals.size;
          locals.set(`__ho_${srcLocal}_src`, { varType: objType, idx: srcLocal, internal: true });
          const lenLocal = locals.size;
          locals.set(`__ho_${lenLocal}_len`, { varType: 'i32', idx: lenLocal, internal: true });
          const idxLocal = locals.size;
          locals.set(`__ho_${idxLocal}_idx`, { varType: 'i32', idx: idxLocal, internal: true });
          const elemLocal = locals.size;
          locals.set(`__ho_${elemLocal}_elem`, { varType: elemT, idx: elemLocal, internal: true });
          const accType = (expr.method === 'any' || expr.method === 'all' || expr.method === 'count')
            ? 'i32'
            : (expr.method === 'find' ? `Option<${elemT}>` : objType);
          const accLocal = locals.size;
          locals.set(`__ho_${accLocal}_acc`, { varType: accType, idx: accLocal, internal: true });

          const prevBinding = locals.get(paramName);
          locals.set(paramName, { varType: elemT, idx: elemLocal });
          const hoLocals = new Map(locals);
          const bodyType = checkExpr(lam.body, locals, deps, calledFns);
          if (prevBinding) locals.set(paramName, prevBinding);
          else locals.delete(paramName);

          if (expr.method !== 'map' && bodyType !== 'bool') {
            throw err(`${expr.method}() predicate must return bool, got ${bodyType}`, lam, 'V0345');
          }

          let retType;
          if (expr.method === 'map') retType = `List<${bodyType}>`;
          else if (expr.method === 'filter') retType = objType;
          else if (expr.method === 'any' || expr.method === 'all') retType = 'bool';
          else if (expr.method === 'count') retType = 'i32';
          else retType = `Option<${elemT}>`;

          expr.hoMeta = {
            method: expr.method,
            srcLocal,
            lenLocal,
            idxLocal,
            elemLocal,
            accLocal,
            paramName,
            elemType: elemT,
            bodyType,
            bodyExpr: lam.body,
            hoLocals
          };
          expr.inferredType = retType;
          return retType;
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
      case 'Lambda': {
        if (expectedType && isFnType(expectedType)) {
          const sig = parseFnType(expectedType);
          if (expr.params.length !== sig.params.length) {
            throw err(`Lambda expects ${sig.params.length} params, got ${expr.params.length}`, expr, 'V0344');
          }
          const lamName = `__lam_${fnLocalsMap.size}_${Math.floor(Math.random() * 1e6)}_${expr.line || 0}_${expr.col || 0}`;
          const lamLocals = new Map();
          const lamParams = expr.params.map((pName, idx) => {
            const pType = sig.params[idx];
            lamLocals.set(pName, { varType: pType, idx });
            return { name: pName, varType: pType };
          });
          const lamReads = new Set();
          const lamCallees = new Set();
          const lamWrites = new Set();
          const bodyRet = checkExpr(expr.body, lamLocals, lamReads, lamCallees, sig.returnType === 'void' ? null : sig.returnType);
          if (sig.returnType !== 'void' && bodyRet !== sig.returnType) {
            throw err(`Lambda return type mismatch: expected ${sig.returnType}, got ${bodyRet}`, expr, 'V0345');
          }
          const lamBody = sig.returnType === 'void'
            ? [{ kind: 'Return', expr: null, line: expr.line, col: expr.col }]
            : [{ kind: 'Return', expr: expr.body, line: expr.line, col: expr.col }];
          const lamFn = {
            name: lamName,
            params: lamParams,
            returnType: sig.returnType,
            body: lamBody,
            isLambdaFn: true,
            line: expr.line,
            col: expr.col
          };
          functions.set(lamName, lamFn);
          fnLocalsMap.set(lamName, lamLocals);
          fnReadStates.set(lamName, lamReads);
          fnCallGraph.set(lamName, lamCallees);
          fnMutatedStates.set(lamName, lamWrites);
          expr.synthesizedFnName = lamName;
          expr.inferredType = expectedType;
          return expectedType;
        }
        throw err(`Lambdas must have a known fn(...) -> T type or be used in List methods (.map, .filter, .any, .all, .count, .find)`, expr, 'V0344');
      }
      case 'Await':
        throw err(`'await' can only be used inside an 'async fn' with fetch_text(url)`, expr, 'V0395');
      default:
        throw err(`Unknown expr kind ${expr.kind}`, expr, 'V0399');
    }
  };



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


  return { checkExpr, checkBlock, fnReadStates, fnCallGraph, fnMutatedStates };
}
