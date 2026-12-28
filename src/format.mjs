/**
 * Browser-compatible formatter and safe auto-fixer for NUMAN (`.numan` / `.volt`).
 * Zero Node.js dependencies.
 */

/**
 * Counts net `{` / `}` brace balance on a single line outside strings and `//` comments.
 */
function scanLineBraces(line) {
  let open = 0;
  let close = 0;
  let leadingClose = 0;
  let seenNonClose = false;
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '"') {
      inStr = true;
      seenNonClose = true;
      continue;
    }
    if (ch === '{') {
      open++;
      seenNonClose = true;
    } else if (ch === '}') {
      close++;
      if (!seenNonClose) leadingClose++;
    } else if (ch !== ' ' && ch !== '\t') {
      seenNonClose = true;
    }
  }
  return { open, close, leadingClose };
}

/**
 * Formats NUMAN source code using brace-aware 2-space indentation,
 * preserving strings, comments, and blank-line grouping.
 * @param {string} source
 * @returns {string}
 */
export function formatNuman(source) {
  const rawLines = String(source).split(/\r?\n/);
  const out = [];
  let depth = 0;
  let blankRun = 0;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      blankRun++;
      if (blankRun <= 1 && out.length > 0) {
        out.push('');
      }
      continue;
    }
    blankRun = 0;

    const { open, close, leadingClose } = scanLineBraces(trimmed);
    const lineDepth = Math.max(0, depth - leadingClose);
    out.push('  '.repeat(lineDepth) + trimmed);
    depth = Math.max(0, depth + open - close);
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n') + '\n';
}

/**
 * Applies safe automatic fixes to NUMAN source code.
 * @param {string} source
 * @returns {{ code: string, fixes: Array<{ title: string, line: number }> }}
 */
export function fixNuman(source) {
  const fixes = [];
  let src = String(source);

  const dupImgRe = /<img\b([^>]*)\bimg\b/g;
  src = src.replace(dupImgRe, (match, inner, offset) => {
    const line = src.slice(0, offset).split(/\r?\n/).length;
    fixes.push({ title: 'Remove duplicate `img` attribute', line });
    return `<img${inner}`;
  });

  const imgCallRe = /\bimg\(([^)]*)\)/g;
  src = src.replace(imgCallRe, (m, attrs, offset) => {
    if (/\balt\s*=/.test(attrs)) return m;
    const line = src.slice(0, offset).split(/\r?\n/).length;
    fixes.push({ title: 'Add missing `alt=""` to `img(...)`', line });
    return `img(${attrs.trim() ? attrs + ', ' : ''}alt="")`;
  });

  const formatted = formatNuman(src);
  return { code: formatted, fixes };
}
