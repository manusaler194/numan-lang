const KEYWORDS = new Set([
  'state', 'shared', 'fn', 'async', 'await', 'component', 'struct', 'enum', 'match', 'view',
  'invariant', 'history', 'limit', 'no_history', 'widget', 'uses',
  'style', 'extern', 'import', 'from', 'persist', 'migrate', 'as', 'version',
  'budget', 'test', 'assert', 'agent', 'action', 'worker', 'spawn', 'then', 'key', 'preview',
  'let', 'if', 'else', 'while', 'for', 'in', 'return',
  'i32', 'f64', 'bool', 'str', 'List', 'Map', 'Option', 'Result',
  'Some', 'None', 'Ok', 'Err', 'true', 'false'
]);

/**
 * Formats a compiler error with source line context and caret.
 * @param {string} message
 * @param {string} source
 * @param {number} line
 * @param {number} col
 * @param {string} [code]
 */
export function formatError(message, source, line, col = 1, code = 'N0001') {
  const head = `[${code}] ${message}`;
  if (!source || !line) return head;
  const lines = source.split(/\r?\n/);
  const srcLine = lines[line - 1] ?? '';
  const pad = String(line).length;
  const pointer = ' '.repeat(Math.max(0, col - 1)) + '^';
  return `${head}\n  ${' '.repeat(pad)} |\n  ${line} | ${srcLine}\n  ${' '.repeat(pad)} | ${pointer}`;
}

export class NumanError extends SyntaxError {
  constructor(message, line = 0, col = 1, source = '', code = 'N0001') {
    super(source ? formatError(message, source, line, col, code) : `[${code}] ${message} at ${line}:${col}`);
    this.code = code;
    this.rawMessage = message;
    this.line = line;
    this.col = col;
  }
}

/**
 * Tokenizes Volt source code into a stream of tokens.
 * @param {string} source
 * @returns {Array<{type: string, value: string, line: number, col: number}>}
 */
export function tokenize(source) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (n = 1) => {
    while (n-- > 0) {
      if (source[i] === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < source.length) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') advance();
      continue;
    }

    const startLine = line;
    const startCol = col;

    const two = source.slice(i, i + 2);
    if (two === '->') {
      tokens.push({ type: 'ARROW', value: '->', line: startLine, col: startCol });
      advance(2);
      continue;
    }
    if (two === '=>') {
      tokens.push({ type: 'FAT_ARROW', value: '=>', line: startLine, col: startCol });
      advance(2);
      continue;
    }
    if (two === '..') {
      tokens.push({ type: 'DOTDOT', value: '..', line: startLine, col: startCol });
      advance(2);
      continue;
    }
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||') {
      tokens.push({ type: 'OP', value: two, line: startLine, col: startCol });
      advance(2);
      continue;
    }

    if ('{}()[]:.,=+-*/%<>!'.includes(ch)) {
      const type = '+-*/%<>!'.includes(ch) ? 'OP' : ch;
      tokens.push({ type, value: ch, line: startLine, col: startCol });
      advance();
      continue;
    }

    if (ch === '"') {
      advance();
      let str = '';
      while (i < source.length && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < source.length) {
          advance();
          const esc = source[i];
          str += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
        } else {
          str += source[i];
        }
        advance();
      }
      if (source[i] !== '"') {
        throw new NumanError('Unterminated string literal', startLine, startCol, source, 'N0101');
      }
      advance();
      tokens.push({ type: 'STRING', value: str, line: startLine, col: startCol });
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      let num = '';
      let isFloat = false;
      while (i < source.length && source[i] >= '0' && source[i] <= '9') {
        num += source[i];
        advance();
      }
      if (source[i] === '.' && source[i + 1] >= '0' && source[i + 1] <= '9') {
        isFloat = true;
        num += '.';
        advance();
        while (i < source.length && source[i] >= '0' && source[i] <= '9') {
          num += source[i];
          advance();
        }
      }
      tokens.push({ type: isFloat ? 'FLOAT' : 'NUMBER', value: num, line: startLine, col: startCol });
      continue;
    }

    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let ident = '';
      while (
        i < source.length &&
        ((source[i] >= 'a' && source[i] <= 'z') ||
          (source[i] >= 'A' && source[i] <= 'Z') ||
          (source[i] >= '0' && source[i] <= '9') ||
          source[i] === '_')
      ) {
        ident += source[i];
        advance();
      }
      const type = KEYWORDS.has(ident) ? 'KW' : 'IDENT';
      tokens.push({ type, value: ident, line: startLine, col: startCol });
      if (ident === 'style') {
        // Scan raw CSS block if followed by '{'
        let j = i;
        while (j < source.length && (source[j] === ' ' || source[j] === '\t' || source[j] === '\r' || source[j] === '\n')) j++;
        if (source[j] === '{') {
          advance(j - i + 1); // consume whitespace + '{'
          const cssStartLine = line;
          const cssStartCol = col;
          let depth = 1;
          let css = '';
          while (i < source.length && depth > 0) {
            if (source[i] === '{') depth++;
            else if (source[i] === '}') depth--;
            if (depth > 0) css += source[i];
            advance();
          }
          if (depth !== 0) {
            throw new NumanError('Unterminated style block', cssStartLine, cssStartCol, source, 'N0103');
          }
          tokens.push({ type: 'STYLE_BLOCK', value: css.trim(), line: cssStartLine, col: cssStartCol });
        }
      }
      continue;
    }

    throw new NumanError(`Unexpected character '${ch}'`, startLine, startCol, source, 'N0102');
  }

  tokens.push({ type: 'EOF', value: '', line, col });
  return tokens;
}
