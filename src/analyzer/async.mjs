import { isListType, isMapType } from '../types.mjs';

/**
 * Checks whether an AST statement list contains any `await` expression/statement.
 */
export function findFirstAwait(stmts) {
  if (!Array.isArray(stmts)) return null;
  for (const s of stmts) {
    if (s.kind === 'AwaitStmt') return s;
    if (s.kind === 'Let' && s.expr?.kind === 'Await') return s;
    if (s.expr?.kind === 'Await') return s;
    const nested =
      findFirstAwait(s.thenBranch) ||
      findFirstAwait(s.elseBranch) ||
      findFirstAwait(s.body);
    if (nested) return nested;
  }
  return null;
}

function rewriteVarsInNode(node, varMap) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((item) => rewriteVarsInNode(item, varMap));

  if (node.kind === 'Var' && varMap.has(node.name)) {
    return { ...node, name: varMap.get(node.name) };
  }
  if (node.kind === 'Assign' && varMap.has(node.name)) {
    return { ...node, name: varMap.get(node.name), expr: rewriteVarsInNode(node.expr, varMap) };
  }
  if (node.kind === 'MethodStmt' && varMap.has(node.objectName)) {
    return {
      ...node,
      objectName: varMap.get(node.objectName),
      args: rewriteVarsInNode(node.args, varMap)
    };
  }
  if (node.kind === 'FieldAssign' && varMap.has(node.objectName)) {
    return {
      ...node,
      objectName: varMap.get(node.objectName),
      expr: rewriteVarsInNode(node.expr, varMap)
    };
  }
  if (node.kind === 'IndexFieldAssign' && varMap.has(node.objectName)) {
    return {
      ...node,
      objectName: varMap.get(node.objectName),
      index: rewriteVarsInNode(node.index, varMap),
      expr: rewriteVarsInNode(node.expr, varMap)
    };
  }
  if (node.kind === 'Let' && varMap.has(node.name)) {
    return {
      kind: 'Assign',
      name: varMap.get(node.name),
      expr: rewriteVarsInNode(node.expr, varMap),
      line: node.line,
      col: node.col
    };
  }

  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (v && typeof v === 'object') out[k] = rewriteVarsInNode(v, varMap);
    else out[k] = v;
  }
  return out;
}

function collectDecls(stmts, out) {
  if (!Array.isArray(stmts)) return;
  for (const s of stmts) {
    if (s.kind === 'Let') out.set(s.name, s.varType);
    if (s.thenBranch) collectDecls(s.thenBranch, out);
    if (s.elseBranch) collectDecls(s.elseBranch, out);
    if (s.body) collectDecls(s.body, out);
  }
}

/**
 * Lowers `async fn` declarations with arbitrary `await fetch_text(url)`
 * (sequential, inside `if`/`else`, or inside `while` loops) into atomic
 * continuation-passing transaction phases.
 * Rejects `await` outside `async fn` with `N0395`.
 */
export function lowerAsyncFunctions({ program, states, getNextGlobalIdx, internLenString, err }) {
  const extraAsyncFns = [];

  for (const fn of program.functions) {
    if (!fn.isAsync) {
      const badAwait = findFirstAwait(fn.body);
      if (badAwait) {
        throw err(`'await' can only be used inside an 'async fn'`, badAwait, 'N0395');
      }
      continue;
    }
    if (!findFirstAwait(fn.body)) continue;

    // Promote params & local `let` variables to hidden `state` globals so they
    // survive across arbitrary sequential / conditional / loop `await` boundaries.
    const decls = new Map();
    for (const p of fn.params) decls.set(p.name, p.varType);
    collectDecls(fn.body, decls);

    const varMap = new Map();
    for (const [vName, vType] of decls.entries()) {
      const gName = `__async_${fn.name}_${vName}`;
      varMap.set(vName, gName);
      const initVal = vType === 'str' ? internLenString('').offset : 0;
      states.set(gName, {
        name: gName,
        varType: vType,
        initVal,
        initItems: isListType(vType) ? [] : null,
        noHistory: true,
        globalIdx: getNextGlobalIdx()
      });
    }

    let stepId = 0;
    const rewrittenBody = rewriteVarsInNode(fn.body, varMap);

    const lowerStmts = (stmts, nextCall) => {
      const idx = stmts.findIndex((s) => Boolean(findFirstAwait([s])));
      if (idx === -1) {
        return nextCall ? [...stmts, nextCall] : stmts;
      }

      const before = stmts.slice(0, idx);
      const s = stmts[idx];
      const after = stmts.slice(idx + 1);

      // Direct await: `await fetch_text(url)` or `g = await fetch_text(url)` (rewritten from `let`)
      const isDirectAssignAwait = s.kind === 'Assign' && s.expr?.kind === 'Await';
      if (s.kind === 'AwaitStmt' || isDirectAssignAwait) {
        const awaitExpr = isDirectAssignAwait ? s.expr.expr : s.expr;
        if (!awaitExpr || awaitExpr.kind !== 'Call' || awaitExpr.name !== 'fetch_text' || awaitExpr.args.length !== 1) {
          throw err(`'await' currently supports fetch_text(url)`, s, 'N0396');
        }
        const contName = `__async_cont_${fn.name}_${stepId++}`;
        const resParam = `__await_res_${stepId}`;
        const contStmts = [];
        if (isDirectAssignAwait) {
          contStmts.push({
            kind: 'Assign',
            name: s.name,
            expr: { kind: 'Var', name: resParam, line: s.line, col: s.col },
            line: s.line,
            col: s.col
          });
        }
        contStmts.push(...lowerStmts(after, nextCall));
        extraAsyncFns.push({
          name: contName,
          params: [{ name: resParam, varType: 'Result<str,str>' }],
          returnType: 'void',
          body: contStmts,
          isAsyncCont: true,
          line: s.line,
          col: s.col
        });
        return [
          ...before,
          {
            kind: 'CallStmt',
            name: 'fetch_text',
            args: [awaitExpr.args[0], { kind: 'Var', name: contName, line: s.line, col: s.col }],
            line: s.line,
            col: s.col
          }
        ];
      }

      // `if` / `else` containing `await`
      if (s.kind === 'If') {
        let joinCall = nextCall;
        if (after.length > 0) {
          const joinName = `__async_join_${fn.name}_${stepId++}`;
          extraAsyncFns.push({
            name: joinName,
            params: [],
            returnType: 'void',
            body: lowerStmts(after, nextCall),
            isAsyncCont: true,
            line: s.line,
            col: s.col
          });
          joinCall = { kind: 'CallStmt', name: joinName, args: [], line: s.line, col: s.col };
        }
        const loweredThen = lowerStmts(s.thenBranch, joinCall);
        const loweredElse = s.elseBranch
          ? lowerStmts(s.elseBranch, joinCall)
          : (joinCall ? [joinCall] : null);
        return [
          ...before,
          { ...s, thenBranch: loweredThen, elseBranch: loweredElse }
        ];
      }

      // `while` loop containing `await`
      if (s.kind === 'While') {
        const loopName = `__async_loop_${fn.name}_${stepId++}`;
        const loopCall = { kind: 'CallStmt', name: loopName, args: [], line: s.line, col: s.col };
        const loopBody = lowerStmts(s.body, loopCall);
        const afterLoop = lowerStmts(after, nextCall);
        extraAsyncFns.push({
          name: loopName,
          params: [],
          returnType: 'void',
          body: [
            {
              kind: 'If',
              cond: s.cond,
              thenBranch: loopBody,
              elseBranch: afterLoop.length > 0 ? afterLoop : null,
              line: s.line,
              col: s.col
            }
          ],
          isAsyncCont: true,
          line: s.line,
          col: s.col
        });
        return [...before, loopCall];
      }

      throw err(`Unsupported 'await' placement`, s, 'N0396');
    };

    const paramSaves = fn.params.map((p) => ({
      kind: 'Assign',
      name: varMap.get(p.name),
      expr: { kind: 'Var', name: p.name, line: fn.line, col: fn.col },
      line: fn.line,
      col: fn.col
    }));

    fn.body = [...paramSaves, ...lowerStmts(rewrittenBody, null)];
  }

  program.functions.push(...extraAsyncFns);
}
