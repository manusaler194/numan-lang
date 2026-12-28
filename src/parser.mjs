import { tokenize, NumanError } from './lexer.mjs';

/**
 * Recursive-descent parser for Volt source tokens.
 * @param {Array<{type: string, value: string, line: number, col: number}>} tokens
 * @param {string} [source]
 */
export function parse(tokens, source = '') {
  let pos = 0;

  const peek = (offset = 0) => tokens[pos + offset] || tokens[tokens.length - 1];
  const next = () => tokens[pos++];

  const err = (msg, tok = peek(), code = 'N0201') => new NumanError(msg, tok.line, tok.col, source, code);

  const expect = (type, value = null) => {
    const tok = peek();
    if (tok.type !== type || (value !== null && tok.value !== value)) {
      throw err(`Expected ${value ?? type}, got '${tok.value || tok.type}'`, tok);
    }
    return next();
  };

  const match = (type, value = null) => {
    const tok = peek();
    if (tok.type === type && (value === null || tok.value === value)) {
      return next();
    }
    return null;
  };

  const parseType = () => {
    const tok = peek();
    if (tok.type === 'KW') {
      next();
      if (tok.value === 'List') {
        expect('OP', '<');
        const elemType = parseType();
        expect('OP', '>');
        return `List<${elemType}>`;
      }
      if (tok.value === 'Map') {
        expect('OP', '<');
        const kType = parseType();
        expect(',');
        const vType = parseType();
        expect('OP', '>');
        return `Map<${kType},${vType}>`;
      }
      if (tok.value === 'Option') {
        expect('OP', '<');
        const elemType = parseType();
        expect('OP', '>');
        return `Option<${elemType}>`;
      }
      if (tok.value === 'Result') {
        expect('OP', '<');
        const okType = parseType();
        expect(',');
        const errType = parseType();
        expect('OP', '>');
        return `Result<${okType},${errType}>`;
      }
      if (tok.value === 'fn') {
        expect('(');
        const paramTypes = [];
        while (peek().type !== ')' && peek().type !== 'EOF') {
          paramTypes.push(parseType());
          match(',');
        }
        expect(')');
        expect('ARROW');
        let retType = 'void';
        if (peek().type === 'IDENT' && peek().value === 'void') {
          next();
        } else {
          retType = parseType();
        }
        return `fn(${paramTypes.join(',')})->${retType}`;
      }
      if (!['i32', 'f64', 'bool', 'str'].includes(tok.value)) {
        throw err(`Unknown type '${tok.value}'`, tok, 'N0202');
      }
      return tok.value;
    }
    if (tok.type === 'IDENT') {
      next();
      return tok.value;
    }
    throw err(`Expected type, got '${tok.value || tok.type}'`, tok, 'N0202');
  };

  const parseInlineExpr = (innerSrc, line, col) => {
    const subTokens = tokenize(innerSrc).map((t) => ({ ...t, line, col }));
    const savedTokens = tokens;
    const savedPos = pos;
    tokens = subTokens;
    pos = 0;
    try {
      return parseExpr();
    } finally {
      tokens = savedTokens;
      pos = savedPos;
    }
  };

  const parseStringExpr = (tok) => {
    const raw = tok.value;
    if (!raw.includes('{')) {
      return { kind: 'StrLit', value: raw, line: tok.line, col: tok.col };
    }
    const parts = [];
    let i = 0;
    while (i < raw.length) {
      const open = raw.indexOf('{', i);
      if (open === -1) {
        parts.push({ kind: 'StrLit', value: raw.slice(i), line: tok.line, col: tok.col });
        break;
      }
      if (open > i) {
        parts.push({ kind: 'StrLit', value: raw.slice(i, open), line: tok.line, col: tok.col });
      }
      let depth = 1;
      let j = open + 1;
      while (j < raw.length && depth > 0) {
        if (raw[j] === '{') depth++;
        else if (raw[j] === '}') depth--;
        j++;
      }
      if (depth !== 0) {
        return { kind: 'StrLit', value: raw, line: tok.line, col: tok.col };
      }
      const innerSrc = raw.slice(open + 1, j - 1);
      parts.push({ kind: 'InterpExpr', expr: parseInlineExpr(innerSrc, tok.line, tok.col), line: tok.line, col: tok.col });
      i = j;
    }
    if (parts.length === 0) return { kind: 'StrLit', value: '', line: tok.line, col: tok.col };
    return parts.reduce((acc, p) => ({ kind: 'Binary', op: '+', left: acc, right: p, line: tok.line, col: tok.col }));
  };

  const parsePrimary = () => {
    const tok = peek();
    if (match('NUMBER')) {
      return { kind: 'IntLit', value: parseInt(tok.value, 10), line: tok.line, col: tok.col };
    }
    if (match('FLOAT')) {
      return { kind: 'FloatLit', value: parseFloat(tok.value), line: tok.line, col: tok.col };
    }
    if (match('STRING')) {
      return parseStringExpr(tok);
    }
    if (tok.type === 'KW' && (tok.value === 'true' || tok.value === 'false')) {
      next();
      return { kind: 'BoolLit', value: tok.value === 'true', line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'Some') {
      next();
      expect('(');
      const expr = parseExpr();
      expect(')');
      return { kind: 'OptionSome', expr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'None') {
      next();
      return { kind: 'OptionNone', line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'Ok') {
      next();
      expect('(');
      const expr = parseExpr();
      expect(')');
      return { kind: 'ResultOk', expr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'Err') {
      next();
      expect('(');
      const expr = parseExpr();
      expect(')');
      return { kind: 'ResultErr', expr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'preview') {
      next();
      const fnName = expect('IDENT').value;
      expect('(');
      const args = [];
      while (peek().type !== ')' && peek().type !== 'EOF') {
        args.push(parseExpr());
        match(',');
      }
      expect(')');
      return { kind: 'PreviewExpr', fnName, args, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'if') {
      next();
      const cond = parseExpr();
      expect('{');
      const thenExpr = parseExpr();
      expect('}');
      expect('KW', 'else');
      expect('{');
      const elseExpr = parseExpr();
      expect('}');
      return { kind: 'IfExpr', cond, thenExpr, elseExpr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'match') {
      next();
      const subject = parseExpr();
      expect('{');
      const arms = [];
      while (peek().type !== '}' && peek().type !== 'EOF') {
        const armTok = peek();
        if (armTok.type === 'KW' && ['Some', 'None', 'Ok', 'Err'].includes(armTok.value)) {
          next();
          let bindName = null;
          if (armTok.value !== 'None') {
            expect('(');
            bindName = expect('IDENT').value;
            expect(')');
          }
          expect('FAT_ARROW');
          const body = parseExpr();
          arms.push({
            patternKind: armTok.value,
            bindName,
            body,
            line: armTok.line,
            col: armTok.col
          });
        } else {
          const enumTok = expect('IDENT');
          expect('.');
          const varTok = expect('IDENT');
          expect('FAT_ARROW');
          const body = parseExpr();
          arms.push({
            patternKind: 'Enum',
            enumName: enumTok.value,
            variant: varTok.value,
            body,
            line: enumTok.line,
            col: enumTok.col
          });
        }
        match(',');
      }
      expect('}');
      return { kind: 'MatchExpr', subject, arms, line: tok.line, col: tok.col };
    }
    if (match('[')) {
      const items = [];
      while (peek().type !== ']' && peek().type !== 'EOF') {
        items.push(parseExpr());
        match(',');
      }
      expect(']');
      return { kind: 'ListLit', items, line: tok.line, col: tok.col };
    }
    if (match('{')) {
      expect('}');
      return { kind: 'MapLit', line: tok.line, col: tok.col };
    }
    if (match('KW', 'await')) {
      const expr = parsePostfix();
      return { kind: 'Await', expr, line: tok.line, col: tok.col };
    }
    if (match('IDENT')) {
      if (match('FAT_ARROW')) {
        const body = parseExpr();
        return { kind: 'Lambda', params: [tok.value], body, line: tok.line, col: tok.col };
      }
      if (match('(')) {
        const args = [];
        while (peek().type !== ')' && peek().type !== 'EOF') {
          args.push(parseExpr());
          match(',');
        }
        expect(')');
        return { kind: 'Call', name: tok.value, args, line: tok.line, col: tok.col };
      }
      if (tok.value[0] >= 'A' && tok.value[0] <= 'Z' && match('{')) {
        const fields = [];
        while (peek().type !== '}' && peek().type !== 'EOF') {
          const fName = expect('IDENT').value;
          expect(':');
          const fVal = parseExpr();
          fields.push({ name: fName, value: fVal });
          match(',');
        }
        expect('}');
        return { kind: 'StructLit', name: tok.value, fields, line: tok.line, col: tok.col };
      }
      return { kind: 'Var', name: tok.value, line: tok.line, col: tok.col };
    }
    if (match('(')) {
      // Detect lambda `(p1, p2, ...) => expr`
      let look = pos;
      const lamParams = [];
      let isLam = false;
      if (tokens[look]?.type === ')' && tokens[look + 1]?.type === 'FAT_ARROW') {
        isLam = true;
      } else if (tokens[look]?.type === 'IDENT') {
        while (tokens[look]?.type === 'IDENT') {
          lamParams.push(tokens[look].value);
          look++;
          if (tokens[look]?.type === ',') { look++; continue; }
          break;
        }
        if (tokens[look]?.type === ')' && tokens[look + 1]?.type === 'FAT_ARROW') {
          isLam = true;
        }
      }
      if (isLam) {
        pos = look + 2; // consume params, ')', '=>'
        const body = parseExpr();
        return { kind: 'Lambda', params: lamParams, body, line: tok.line, col: tok.col };
      }
      const expr = parseExpr();
      expect(')');
      return expr;
    }
    throw err(`Unexpected token '${tok.value}' in expression`, tok);
  };

  const parsePostfix = () => {
    let expr = parsePrimary();
    while (true) {
      if (match('.')) {
        const memberTok = expect('IDENT');
        if (match('(')) {
          const args = [];
          while (peek().type !== ')' && peek().type !== 'EOF') {
            args.push(parseExpr());
            match(',');
          }
          expect(')');
          expr = {
            kind: 'MethodCall',
            object: expr,
            method: memberTok.value,
            args,
            line: memberTok.line,
            col: memberTok.col
          };
        } else {
          expr = {
            kind: 'FieldAccess',
            object: expr,
            field: memberTok.value,
            line: memberTok.line,
            col: memberTok.col
          };
        }
      } else if (match('[')) {
        const index = parseExpr();
        expect(']');
        expr = { kind: 'Index', object: expr, index, line: expr.line, col: expr.col };
      } else {
        break;
      }
    }
    return expr;
  };

  const parseUnary = () => {
    const tok = peek();
    if (tok.type === 'OP' && (tok.value === '-' || tok.value === '!')) {
      next();
      return { kind: 'Unary', op: tok.value, expr: parseUnary(), line: tok.line, col: tok.col };
    }
    return parsePostfix();
  };

  const parseMul = () => {
    let left = parseUnary();
    while (peek().type === 'OP' && ['*', '/', '%'].includes(peek().value)) {
      const op = next().value;
      left = { kind: 'Binary', op, left, right: parseUnary(), line: left.line, col: left.col };
    }
    return left;
  };

  const parseAdd = () => {
    let left = parseMul();
    while (peek().type === 'OP' && ['+', '-'].includes(peek().value)) {
      const op = next().value;
      left = { kind: 'Binary', op, left, right: parseMul(), line: left.line, col: left.col };
    }
    return left;
  };

  const parseCmp = () => {
    let left = parseAdd();
    while (peek().type === 'OP' && ['==', '!=', '<', '<=', '>', '>='].includes(peek().value)) {
      const op = next().value;
      left = { kind: 'Binary', op, left, right: parseAdd(), line: left.line, col: left.col };
    }
    return left;
  };

  const parseAnd = () => {
    let left = parseCmp();
    while (peek().type === 'OP' && peek().value === '&&') {
      const op = next().value;
      left = { kind: 'Binary', op, left, right: parseCmp(), line: left.line, col: left.col };
    }
    return left;
  };

  const parseOr = () => {
    let left = parseAnd();
    while (peek().type === 'OP' && peek().value === '||') {
      const op = next().value;
      left = { kind: 'Binary', op, left, right: parseAnd(), line: left.line, col: left.col };
    }
    return left;
  };

  const parseExpr = () => parseOr();

  const parseBlock = () => {
    expect('{');
    const stmts = [];
    while (peek().type !== '}' && peek().type !== 'EOF') {
      stmts.push(parseStmt());
    }
    expect('}');
    return stmts;
  };

  const parseStmt = () => {
    const tok = peek();
    if (tok.type === 'KW' && tok.value === 'let') {
      next();
      const name = expect('IDENT').value;
      let varType = null;
      if (match(':')) {
        varType = parseType();
      }
      expect('=');
      const expr = parseExpr();
      if (!varType) {
        varType = expr.kind === 'Await' ? 'Result<str,str>' : 'i32';
      }
      return { kind: 'Let', name, varType, expr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'await') {
      next();
      const expr = parsePostfix();
      return { kind: 'AwaitStmt', expr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'if') {
      next();
      const cond = parseExpr();
      const thenBranch = parseBlock();
      let elseBranch = null;
      if (peek().type === 'KW' && peek().value === 'else') {
        next();
        elseBranch = parseBlock();
      }
      return { kind: 'If', cond, thenBranch, elseBranch, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'while') {
      next();
      const cond = parseExpr();
      const body = parseBlock();
      return { kind: 'While', cond, body, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'for') {
      next();
      const itemName = expect('IDENT').value;
      expect('KW', 'in');
      const listExpr = parseExpr();
      const body = parseBlock();
      return { kind: 'ForStmt', itemName, listExpr, body, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'spawn') {
      next();
      const fnName = expect('IDENT').value;
      expect('(');
      const args = [];
      while (peek().type !== ')' && peek().type !== 'EOF') {
        args.push(parseExpr());
        match(',');
      }
      expect(')');
      expect('KW', 'then');
      const callbackName = expect('IDENT').value;
      return { kind: 'Spawn', fnName, args, callbackName, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'assert') {
      next();
      const expr = parseExpr();
      return { kind: 'Assert', expr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'return') {
      next();
      const expr = peek().type === '}' ? null : parseExpr();
      return { kind: 'Return', expr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'IDENT') {
      const nameTok = next();
      const name = nameTok.value;
      if (match('[')) {
        const index = parseExpr();
        expect(']');
        expect('.');
        const fieldTok = expect('IDENT');
        expect('=');
        const expr = parseExpr();
        return {
          kind: 'IndexFieldAssign',
          objectName: name,
          index,
          field: fieldTok.value,
          expr,
          line: nameTok.line,
          col: nameTok.col
        };
      }
      if (match('.')) {
        const memberTok = expect('IDENT');
        if (match('(')) {
          const args = [];
          while (peek().type !== ')' && peek().type !== 'EOF') {
            args.push(parseExpr());
            match(',');
          }
          expect(')');
          return {
            kind: 'MethodStmt',
            objectName: name,
            method: memberTok.value,
            args,
            line: nameTok.line,
            col: nameTok.col
          };
        }
        expect('=');
        const expr = parseExpr();
        return {
          kind: 'FieldAssign',
          objectName: name,
          field: memberTok.value,
          expr,
          line: nameTok.line,
          col: nameTok.col
        };
      }
      if (match('(')) {
        const args = [];
        while (peek().type !== ')' && peek().type !== 'EOF') {
          args.push(parseExpr());
          match(',');
        }
        expect(')');
        return { kind: 'CallStmt', name, args, line: tok.line, col: tok.col };
      }
      expect('=');
      const expr = parseExpr();
      return { kind: 'Assign', name, expr, line: tok.line, col: tok.col };
    }
    throw err(`Unexpected statement '${tok.value}'`, tok);
  };

  const parseUiNode = () => {
    const tok = peek();
    if (tok.type === 'STRING') {
      next();
      if (tok.value.includes('{')) {
        return { kind: 'ReactiveText', expr: parseStringExpr(tok), line: tok.line, col: tok.col };
      }
      return { kind: 'TextNode', value: tok.value, line: tok.line, col: tok.col };
    }
    if (match('{')) {
      const expr = parseExpr();
      expect('}');
      return { kind: 'ReactiveText', expr, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'if') {
      next();
      const cond = parseExpr();
      expect('{');
      const children = [];
      while (peek().type !== '}' && peek().type !== 'EOF') {
        children.push(parseUiNode());
      }
      expect('}');
      return { kind: 'UiIf', cond, children, line: tok.line, col: tok.col };
    }
    if (tok.type === 'KW' && tok.value === 'for') {
      next();
      let itemName = null;
      let indexName = null;
      if (match('(')) {
        itemName = expect('IDENT').value;
        expect(',');
        indexName = expect('IDENT').value;
        expect(')');
      } else {
        itemName = expect('IDENT').value;
      }
      expect('KW', 'in');
      const listExpr = parseExpr();
      let keyExpr = null;
      if (match('KW', 'key')) {
        keyExpr = parseExpr();
      }
      expect('{');
      const children = [];
      while (peek().type !== '}' && peek().type !== 'EOF') {
        children.push(parseUiNode());
      }
      expect('}');
      return { kind: 'UiFor', itemName, indexName, listExpr, keyExpr, children, line: tok.line, col: tok.col };
    }
    if (tok.type === 'IDENT') {
      const tag = next().value;
      const attrs = [];
      if (match('(')) {
        while (peek().type !== ')' && peek().type !== 'EOF') {
          const keyTok = peek();
          const key = (keyTok.type === 'KW' && keyTok.value === 'style')
            ? next().value
            : expect('IDENT').value;
          expect('=');
          const valTok = peek();
          if (valTok.type === 'STRING') {
            next();
            attrs.push({ key, kind: 'string', value: valTok.value, line: valTok.line, col: valTok.col });
          } else if (match('{')) {
            const expr = parseExpr();
            expect('}');
            attrs.push({ key, kind: 'expr', expr, line: valTok.line, col: valTok.col });
          } else if (valTok.type === 'IDENT' && key.startsWith('on_')) {
            const fnName = next().value;
            const args = [];
            if (match('(')) {
              while (peek().type !== ')' && peek().type !== 'EOF') {
                args.push(parseExpr());
                match(',');
              }
              expect(')');
            }
            attrs.push({ key, kind: 'handler', value: fnName, args, line: valTok.line, col: valTok.col });
          } else {
            const expr = parseExpr();
            attrs.push({ key, kind: 'expr', expr, line: valTok.line, col: valTok.col });
          }
          match(',');
        }
        expect(')');
      }
      const children = [];
      if (match('{')) {
        while (peek().type !== '}' && peek().type !== 'EOF') {
          children.push(parseUiNode());
        }
        expect('}');
      }
      return { kind: 'Element', tag, attrs, children, line: tok.line, col: tok.col };
    }
    throw err(`Unexpected UI node '${tok.value}'`, tok);
  };

  const program = {
    imports: [],
    externs: [],
    styles: [],
    states: [],
    functions: [],
    components: [],
    structs: [],
    enums: [],
    invariants: [],
    persists: [],
    migrations: [],
    tests: [],
    agentActions: [],
    budget: null,
    historyLimit: 0,
    widget: null,
    view: null
  };

  while (peek().type !== 'EOF') {
    const tok = peek();
    if (tok.type === 'KW' && tok.value === 'import') {
      next();
      const names = [];
      if (match('{')) {
        while (peek().type !== '}' && peek().type !== 'EOF') {
          names.push(expect('IDENT').value);
          match(',');
        }
        expect('}');
        expect('KW', 'from');
      }
      const pathTok = expect('STRING');
      program.imports.push({ names, path: pathTok.value, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'style') {
      next();
      const cssTok = expect('STYLE_BLOCK');
      program.styles.push(cssTok.value);
    } else if (tok.type === 'KW' && tok.value === 'extern') {
      next();
      expect('KW', 'fn');
      const name = expect('IDENT').value;
      expect('(');
      const params = [];
      while (peek().type !== ')' && peek().type !== 'EOF') {
        const pName = expect('IDENT').value;
        expect(':');
        const pType = parseType();
        params.push({ name: pName, varType: pType });
        match(',');
      }
      expect(')');
      let returnType = 'void';
      if (match('ARROW')) {
        returnType = parseType();
      }
      program.externs.push({ name, params, returnType, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'persist') {
      next();
      const stateName = expect('IDENT').value;
      expect('KW', 'as');
      const key = expect('STRING').value;
      expect('KW', 'version');
      const ver = parseInt(expect('NUMBER').value, 10);
      program.persists.push({ stateName, key, version: ver, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'migrate') {
      next();
      const stateName = expect('IDENT').value;
      const fromVer = parseInt(expect('NUMBER').value, 10);
      expect('ARROW');
      const toVer = parseInt(expect('NUMBER').value, 10);
      const body = parseBlock();
      program.migrations.push({ stateName, fromVer, toVer, body, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'budget') {
      next();
      expect('{');
      const b = {};
      while (peek().type !== '}' && peek().type !== 'EOF') {
        const k = expect('IDENT').value;
        expect(':');
        const num = parseInt(expect('NUMBER').value, 10);
        let mult = 1;
        if (peek().type === 'IDENT') {
          const unit = next().value.toUpperCase();
          if (unit === 'KB') mult = 1024;
          else if (unit === 'MB') mult = 1024 * 1024;
          else if (unit === 'B') mult = 1;
          else if (unit === 'MS') mult = 1;
        }
        b[k] = num * mult;
        match(',');
      }
      expect('}');
      program.budget = b;
    } else if (tok.type === 'KW' && tok.value === 'test') {
      next();
      const name = expect('STRING').value;
      const body = parseBlock();
      program.tests.push({ name, body, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'agent') {
      next();
      expect('KW', 'action');
      const fnName = expect('IDENT').value;
      expect('(');
      const params = [];
      while (peek().type !== ')' && peek().type !== 'EOF') {
        const pName = expect('IDENT').value;
        expect(':');
        const pType = parseType();
        params.push({ name: pName, varType: pType });
        match(',');
      }
      expect(')');
      const requiresConfirmation =
        (peek().type === 'IDENT' || peek().type === 'KW') && peek().value === 'confirm'
          ? Boolean(next())
          : false;
      const desc = expect('STRING').value;
      program.agentActions.push({ fnName, params, requiresConfirmation, description: desc, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'widget') {
      next();
      const name = expect('IDENT').value;
      expect('{');
      const capabilities = [];
      while (peek().type !== '}' && peek().type !== 'EOF') {
        expect('KW', 'uses');
        const capName = expect('IDENT').value;
        let arg = null;
        if (match('(')) {
          if (peek().type === 'STRING') arg = next().value;
          else if (peek().type === 'IDENT') {
            const k = next().value;
            if (match(':')) arg = `${k}:${expect('STRING').value}`;
            else arg = k;
          }
          expect(')');
        }
        capabilities.push({ cap: capName, arg });
        match(',');
      }
      expect('}');
      program.widget = { name, capabilities, line: tok.line, col: tok.col };
    } else if (tok.type === 'KW' && tok.value === 'history') {
      next();
      expect('KW', 'limit');
      const numTok = expect('NUMBER');
      program.historyLimit = parseInt(numTok.value, 10);
    } else if (tok.type === 'KW' && tok.value === 'invariant') {
      next();
      let message = 'invariant violated';
      if (peek().type === 'STRING') {
        message = next().value;
      }
      const expr = parseExpr();
      program.invariants.push({ message, expr, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'enum') {
      next();
      const name = expect('IDENT').value;
      expect('{');
      const variants = [];
      while (peek().type !== '}' && peek().type !== 'EOF') {
        variants.push(expect('IDENT').value);
        match(',');
      }
      expect('}');
      program.enums.push({ name, variants, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'struct') {
      next();
      const name = expect('IDENT').value;
      expect('{');
      const fields = [];
      while (peek().type !== '}' && peek().type !== 'EOF') {
        const fName = expect('IDENT').value;
        expect(':');
        const fType = parseType();
        fields.push({ name: fName, varType: fType });
        match(',');
      }
      expect('}');
      program.structs.push({ name, fields, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && (tok.value === 'state' || tok.value === 'shared')) {
      const isShared = tok.value === 'shared';
      next();
      if (isShared) expect('KW', 'state');
      const name = expect('IDENT').value;
      expect(':');
      const varType = parseType();
      expect('=');
      const init = parseExpr();
      const noHistory = Boolean(match('KW', 'no_history'));
      program.states.push({ name, varType, init, noHistory, isShared, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'worker') {
      next();
      expect('KW', 'fn');
      const name = expect('IDENT').value;
      expect('(');
      const params = [];
      while (peek().type !== ')' && peek().type !== 'EOF') {
        const pName = expect('IDENT').value;
        expect(':');
        const pType = parseType();
        params.push({ name: pName, varType: pType });
        match(',');
      }
      expect(')');
      let returnType = 'void';
      if (match('ARROW')) {
        returnType = parseType();
      }
      const body = parseBlock();
      program.functions.push({ name, params, returnType, body, isWorker: true, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'async') {
      next();
      expect('KW', 'fn');
      const name = expect('IDENT').value;
      expect('(');
      const params = [];
      while (peek().type !== ')' && peek().type !== 'EOF') {
        const pName = expect('IDENT').value;
        expect(':');
        const pType = parseType();
        params.push({ name: pName, varType: pType });
        match(',');
      }
      expect(')');
      let returnType = 'void';
      if (match('ARROW')) {
        returnType = parseType();
      }
      const body = parseBlock();
      program.functions.push({ name, params, returnType, body, isAsync: true, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'fn') {
      next();
      const name = expect('IDENT').value;
      expect('(');
      const params = [];
      while (peek().type !== ')' && peek().type !== 'EOF') {
        const pName = expect('IDENT').value;
        expect(':');
        const pType = parseType();
        params.push({ name: pName, varType: pType });
        match(',');
      }
      expect(')');
      let returnType = 'void';
      if (match('ARROW')) {
        returnType = parseType();
      }
      const body = parseBlock();
      program.functions.push({ name, params, returnType, body, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'component') {
      next();
      const name = expect('IDENT').value;
      expect('(');
      const params = [];
      while (peek().type !== ')' && peek().type !== 'EOF') {
        const pName = expect('IDENT').value;
        expect(':');
        const pType = parseType();
        params.push({ name: pName, varType: pType });
        match(',');
      }
      expect(')');
      expect('{');
      const body = [];
      const localStates = [];
      const localFns = [];
      while (peek().type !== '}' && peek().type !== 'EOF') {
        if (peek().type === 'KW' && peek().value === 'state') {
          next();
          const sName = expect('IDENT').value;
          expect(':');
          const sType = parseType();
          expect('=');
          const sInit = parseExpr();
          localStates.push({ name: sName, varType: sType, init: sInit, noHistory: false, line: tok.line, col: tok.col });
        } else if (peek().type === 'KW' && peek().value === 'fn') {
          next();
          const fName = expect('IDENT').value;
          expect('(');
          const fParams = [];
          while (peek().type !== ')' && peek().type !== 'EOF') {
            const pName = expect('IDENT').value;
            expect(':');
            const pType = parseType();
            fParams.push({ name: pName, varType: pType });
            match(',');
          }
          expect(')');
          let fRet = 'void';
          if (match('ARROW')) fRet = parseType();
          const fBody = parseBlock();
          localFns.push({ name: fName, params: fParams, returnType: fRet, body: fBody, line: tok.line, col: tok.col });
        } else {
          body.push(parseUiNode());
        }
      }
      expect('}');
      program.components.push({ name, params, localStates, localFns, body, line: tok.line, col: tok.col });
    } else if (tok.type === 'KW' && tok.value === 'view') {
      next();
      expect('{');
      const roots = [];
      while (peek().type !== '}' && peek().type !== 'EOF') {
        roots.push(parseUiNode());
      }
      expect('}');
      program.view = roots;
    } else {
      throw err(`Unexpected top-level token '${tok.value}'`, tok);
    }
  }

  return program;
}
