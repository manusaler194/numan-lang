export function measureUiDepth(nodes) {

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

export function evalConstExpr(expr, expectedType, internLenString, enums, err) {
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
      throw err(`Enum '${expectedType}' has no variant '${expr.field}'`, expr, 'N0313');
    }
    return enumDef.variants.get(expr.field);
  }
  if (expr.kind === 'Unary' && expr.op === '-' && expr.expr.kind === 'IntLit' && expectedType === 'i32') {
    return -expr.expr.value | 0;
  }
  if (expr.kind === 'Unary' && expr.op === '-' && (expr.expr.kind === 'FloatLit' || expr.expr.kind === 'IntLit') && expectedType === 'f64') {
    return -expr.expr.value;
  }
  throw err(`State initializer must be a constant ${expectedType} literal`, expr, 'N0305');
}


export function createUiExpander({
  components, states, functions,
  fnLocalsMap, fnReadStates, fnCallGraph, fnMutatedStates,
  internLenString, enums, err,
  getNextGlobalIdx, checkBlock
}) {
  let compInstanceCounter = 0;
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

  const substStmts = (stmts, bindings) =>
    (stmts || []).map((st) => {
      const s = { ...st };
      if (s.expr) s.expr = substExpr(s.expr, bindings);
      if (s.cond) s.cond = substExpr(s.cond, bindings);
      if (s.listExpr) s.listExpr = substExpr(s.listExpr, bindings);
      if (s.index) s.index = substExpr(s.index, bindings);
      if (s.args) s.args = s.args.map((a) => substExpr(a, bindings));
      if (s.name && bindings.has(s.name) && bindings.get(s.name).kind === 'Var') {
        s.name = bindings.get(s.name).name;
      }
      if (s.objectName && bindings.has(s.objectName) && bindings.get(s.objectName).kind === 'Var') {
        s.objectName = bindings.get(s.objectName).name;
      }
      if (s.thenBranch) s.thenBranch = substStmts(s.thenBranch, bindings);
      if (s.elseBranch) s.elseBranch = substStmts(s.elseBranch, bindings);
      if (s.body) s.body = substStmts(s.body, bindings);
      return s;
    });

  const expandUi = (node, stack = new Map(), inIf = false) => {
    if (node.kind === 'ReactiveText') {
      return { ...node, expr: substExpr(node.expr, new Map()) };
    }
    if (node.kind === 'Element' && components.has(node.tag)) {
      let maxDepth = 8;
      const maxDepthAttr = node.attrs.find((a) => a.key === 'max_depth');
      if (maxDepthAttr && maxDepthAttr.kind === 'expr' && maxDepthAttr.expr?.kind === 'IntLit') {
        maxDepth = Math.max(1, maxDepthAttr.expr.value);
      } else if (stack.has(node.tag)) {
        maxDepth = stack.get(node.tag).maxDepth;
      }
      if (stack.has(node.tag)) {
        if (!inIf) {
          throw err(`Recursive component '${node.tag}' is not supported without an 'if' guard`, node, 'N0380');
        }
        const entry = stack.get(node.tag);
        if (entry.depth >= maxDepth) {
          return [];
        }
      }
      const comp = components.get(node.tag);
      const instId = compInstanceCounter++;
      const bindings = new Map();
      for (const p of comp.params) {
        const attr = node.attrs.find((a) => a.key === p.name);
        if (!attr) {
          throw err(`Component '${comp.name}' missing prop '${p.name}'`, node, 'N0381');
        }
        if (attr.kind === 'string') {
          bindings.set(p.name, { kind: 'StrLit', value: attr.value, line: attr.line, col: attr.col });
        } else if (attr.kind === 'expr') {
          bindings.set(p.name, attr.expr);
        } else {
          throw err(`Invalid prop '${p.name}' for component '${comp.name}'`, attr, 'N0382');
        }
      }
      // Instantiate component-local states & functions with unique mangled names
      for (const lst of comp.localStates || []) {
        const mangled = `__c${instId}_${lst.name}`;
        bindings.set(lst.name, { kind: 'Var', name: mangled, line: lst.line, col: lst.col });
        const initVal = evalConstExpr(lst.init, lst.varType, internLenString, enums, err);
        states.set(mangled, { name: mangled, varType: lst.varType, initVal, initItems: null, noHistory: false, globalIdx: getNextGlobalIdx() });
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
      const nextStack = new Map(stack);
      const prevDepth = stack.has(node.tag) ? stack.get(node.tag).depth : 0;
      nextStack.set(node.tag, { depth: prevDepth + 1, maxDepth });
      const substUi = (n, curInIf = inIf) => {
        if (n.kind === 'ReactiveText') return { ...n, expr: substExpr(n.expr, bindings) };
        if (n.kind === 'UiIf') {
          return { ...n, cond: substExpr(n.cond, bindings), children: n.children.flatMap((ch) => substUi(ch, true)) };
        }
        if (n.kind === 'UiFor') {
          return {
            ...n,
            listExpr: substExpr(n.listExpr, bindings),
            children: n.children.flatMap((ch) => substUi(ch, curInIf))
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
          const expanded = { ...n, attrs: newAttrs, children: n.children.flatMap((ch) => substUi(ch, curInIf)) };
          return expandUi(expanded, nextStack, curInIf);
        }
        return { ...n };
      };
      return comp.body.flatMap((b) => substUi(b, inIf));
    }
    if (node.kind === 'UiIf') {
      return { ...node, children: node.children.flatMap((c) => expandUi(c, stack, true)) };
    }
    if (node.kind === 'Element' || node.kind === 'UiFor') {
      return { ...node, children: node.children.flatMap((c) => expandUi(c, stack, inIf)) };
    }
    return node;
  };


  return { expandUi, substExpr };
}
