#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyzeNuman } from '../src/compiler.mjs';
import { formatNuman, fixNuman } from '../src/format.mjs';

const NUMAN_KEYWORDS = [
  'state', 'fn', 'async', 'await', 'component', 'struct', 'enum', 'match', 'view',
  'invariant', 'history', 'limit', 'no_history', 'widget', 'uses',
  'style', 'extern', 'import', 'from', 'persist', 'migrate', 'as', 'version',
  'budget', 'test', 'assert', 'agent', 'action', 'confirm', 'worker', 'spawn', 'then', 'key',
  'preview', 'shared', 'let', 'if', 'else', 'while', 'for', 'in', 'return',
  'i32', 'f64', 'bool', 'str', 'List', 'Map', 'Option', 'Result'
];

function getWordAt(text, line0, char0) {
  const lines = text.split(/\r?\n/);
  const line = lines[line0] || '';
  let start = char0;
  let end = char0;
  while (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) start--;
  while (end < line.length && /[A-Za-z0-9_]/.test(line[end])) end++;
  return line.slice(start, end);
}

function findDeclRange(text, name) {
  const lines = text.split(/\r?\n/);
  const re = new RegExp(`\\b(?:state|fn|struct|enum|component)\\s+${name}\\b`);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re);
    if (m) {
      const col = lines[i].indexOf(name);
      return {
        start: { line: i, character: Math.max(0, col) },
        end: { line: i, character: Math.max(0, col) + name.length }
      };
    }
  }
  return null;
}

export function createLspSession(emit = () => {}) {
  const docs = new Map();

  const validateDoc = (uri, text) => {
    const diagnostics = [];
    try {
      const ir = analyzeNuman(text);
      for (const w of ir.warnings || []) {
        const l0 = Math.max(0, (w.line || 1) - 1);
        diagnostics.push({
          range: { start: { line: l0, character: 0 }, end: { line: l0, character: 80 } },
          severity: 2,
          code: w.code || 'W0001',
          source: 'numan',
          message: w.message
        });
      }
      docs.set(uri, { text, ir });
    } catch (err) {
      const l0 = Math.max(0, (err.line || 1) - 1);
      const c0 = Math.max(0, (err.col || 1) - 1);
      diagnostics.push({
        range: { start: { line: l0, character: c0 }, end: { line: l0, character: c0 + 10 } },
        severity: 1,
        code: err.code || 'N0001',
        source: 'numan',
        message: err.rawMessage || err.message
      });
      const prev = docs.get(uri);
      docs.set(uri, { text, ir: prev?.ir || null });
    }
    emit({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri, diagnostics }
    });
  };

  const handleMessage = (msg) => {
    if (!msg || !msg.method) return null;

    if (msg.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            completionProvider: { triggerCharacters: ['.', ':'] },
            definitionProvider: true,
            hoverProvider: true,
            renameProvider: true,
            documentFormattingProvider: true,
            codeActionProvider: true,
            documentSymbolProvider: true
          },
          serverInfo: { name: 'numan-lsp', version: '0.4.0' }
        }
      };
    }

    if (msg.method === 'shutdown') {
      return { jsonrpc: '2.0', id: msg.id, result: null };
    }

    if (msg.method === 'textDocument/didOpen') {
      const { uri, text } = msg.params.textDocument;
      validateDoc(uri, text);
      return null;
    }

    if (msg.method === 'textDocument/didChange') {
      const uri = msg.params.textDocument.uri;
      const text = msg.params.contentChanges?.[0]?.text ?? '';
      validateDoc(uri, text);
      return null;
    }

    if (msg.method === 'textDocument/completion') {
      const doc = docs.get(msg.params.textDocument.uri);
      const items = NUMAN_KEYWORDS.map((k) => ({ label: k, kind: 14 }));
      if (doc?.ir) {
        for (const [name, st] of doc.ir.states.entries()) {
          items.push({ label: name, kind: 6, detail: `state ${st.varType}` });
        }
        for (const [name, fn] of doc.ir.functions.entries()) {
          if (!name.startsWith('__')) {
            items.push({ label: name, kind: 3, detail: `fn(${fn.params.map((p) => `${p.name}: ${p.varType}`).join(', ')}) -> ${fn.returnType}` });
          }
        }
        for (const name of doc.ir.structs.keys()) items.push({ label: name, kind: 22, detail: 'struct' });
        for (const name of doc.ir.enums.keys()) items.push({ label: name, kind: 13, detail: 'enum' });
      }
      return { jsonrpc: '2.0', id: msg.id, result: items };
    }

    if (msg.method === 'textDocument/definition') {
      const { textDocument, position } = msg.params;
      const doc = docs.get(textDocument.uri);
      if (!doc) return { jsonrpc: '2.0', id: msg.id, result: null };
      const word = getWordAt(doc.text, position.line, position.character);
      const range = word ? findDeclRange(doc.text, word) : null;
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: range ? { uri: textDocument.uri, range } : null
      };
    }

    if (msg.method === 'textDocument/hover') {
      const { textDocument, position } = msg.params;
      const doc = docs.get(textDocument.uri);
      if (!doc || !doc.ir) return { jsonrpc: '2.0', id: msg.id, result: null };
      const word = getWordAt(doc.text, position.line, position.character);
      let contents = null;
      if (doc.ir.states.has(word)) {
        const st = doc.ir.states.get(word);
        const muts = Array.from(doc.ir.fnMutatedStates.entries()).filter(([, w]) => w.has(word)).map(([f]) => f);
        contents = `**state** \`${word}: ${st.varType}\`\n\nMutated by: ${muts.join(', ') || 'none'}`;
      } else if (doc.ir.functions.has(word)) {
        const fn = doc.ir.functions.get(word);
        contents = `**fn** \`${word}(${fn.params.map((p) => `${p.name}: ${p.varType}`).join(', ')}) -> ${fn.returnType}\``;
      }
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: contents ? { contents: { kind: 'markdown', value: contents } } : null
      };
    }

    if (msg.method === 'textDocument/rename') {
      const { textDocument, position, newName } = msg.params;
      const doc = docs.get(textDocument.uri);
      if (!doc || !newName) return { jsonrpc: '2.0', id: msg.id, result: null };
      const word = getWordAt(doc.text, position.line, position.character);
      if (!word) return { jsonrpc: '2.0', id: msg.id, result: null };
      const lines = doc.text.split(/\r?\n/);
      const edits = [];
      const re = new RegExp(`\\b${word}\\b`, 'g');
      for (let i = 0; i < lines.length; i++) {
        let m;
        while ((m = re.exec(lines[i])) !== null) {
          edits.push({
            range: {
              start: { line: i, character: m.index },
              end: { line: i, character: m.index + word.length }
            },
            newText: newName
          });
        }
      }
      return { jsonrpc: '2.0', id: msg.id, result: { changes: { [textDocument.uri]: edits } } };
    }

    if (msg.method === 'textDocument/formatting') {
      const uri = msg.params?.textDocument?.uri;
      const doc = docs.get(uri);
      if (!doc) return { jsonrpc: '2.0', id: msg.id, result: [] };
      const formatted = formatNuman(doc.text);
      if (formatted === doc.text) {
        return { jsonrpc: '2.0', id: msg.id, result: [] };
      }
      const lines = doc.text.split(/\r?\n/);
      const lastLine = Math.max(0, lines.length - 1);
      const lastChar = (lines[lastLine] || '').length;
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: lastLine, character: lastChar }
            },
            newText: formatted
          }
        ]
      };
    }

    if (msg.method === 'textDocument/codeAction') {
      const uri = msg.params?.textDocument?.uri;
      const doc = docs.get(uri);
      if (!doc) return { jsonrpc: '2.0', id: msg.id, result: [] };
      const { code, fixes } = fixNuman(doc.text);
      if (code === doc.text || fixes.length === 0) {
        return { jsonrpc: '2.0', id: msg.id, result: [] };
      }
      const lines = doc.text.split(/\r?\n/);
      const lastLine = Math.max(0, lines.length - 1);
      const lastChar = (lines[lastLine] || '').length;
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: [
          {
            title: fixes.length === 1 ? fixes[0].title : `NUMAN: Apply ${fixes.length} quick fixes`,
            kind: 'quickfix',
            edit: {
              changes: {
                [uri]: [
                  {
                    range: {
                      start: { line: 0, character: 0 },
                      end: { line: lastLine, character: lastChar }
                    },
                    newText: code
                  }
                ]
              }
            }
          }
        ]
      };
    }

    if (msg.method === 'textDocument/documentSymbol') {
      const uri = msg.params?.textDocument?.uri;
      const doc = docs.get(uri);
      if (!doc) return { jsonrpc: '2.0', id: msg.id, result: [] };
      const lines = doc.text.split(/\r?\n/);
      const symbols = [];
      const addSym = (name, kind, line0, col0, len) => {
        const range = {
          start: { line: line0, character: col0 },
          end: { line: line0, character: col0 + len }
        };
        symbols.push({ name, kind, range, selectionRange: range });
      };
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let m;
        if ((m = line.match(/^\s*(?:shared\s+)?state\s+([A-Za-z_]\w*)/))) {
          addSym(m[1], 13, i, line.indexOf(m[1]), m[1].length); // Variable
        } else if ((m = line.match(/^\s*(?:async\s+|worker\s+|extern\s+)?fn\s+([A-Za-z_]\w*)/))) {
          if (!m[1].startsWith('__')) {
            addSym(m[1], 12, i, line.indexOf(m[1]), m[1].length); // Function
          }
        } else if ((m = line.match(/^\s*struct\s+([A-Za-z_]\w*)/))) {
          addSym(m[1], 23, i, line.indexOf(m[1]), m[1].length); // Struct
        } else if ((m = line.match(/^\s*enum\s+([A-Za-z_]\w*)/))) {
          addSym(m[1], 10, i, line.indexOf(m[1]), m[1].length); // Enum
        } else if ((m = line.match(/^\s*component\s+([A-Za-z_]\w*)/))) {
          addSym(m[1], 5, i, line.indexOf(m[1]), m[1].length); // Class
        } else if ((m = line.match(/^\s*invariant\s+"([^"]*)"/))) {
          addSym(`invariant "${m[1]}"`, 14, i, line.indexOf('invariant'), 'invariant'.length); // Constant
        } else if ((m = line.match(/^\s*view\b/))) {
          addSym('view', 6, i, line.indexOf('view'), 'view'.length); // Method
        }
      }
      return { jsonrpc: '2.0', id: msg.id, result: symbols };
    }

    if (msg.id !== undefined) {
      return { jsonrpc: '2.0', id: msg.id, result: null };
    }
    return null;
  };

  return { handleMessage, docs };
}

function startStdioServer() {
  const send = (payload) => {
    const json = JSON.stringify(payload);
    const bytes = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  };
  const session = createLspSession(send);
  let buf = Buffer.alloc(0);

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const header = buf.slice(0, headerEnd).toString('utf8');
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        buf = buf.slice(headerEnd + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      const total = headerEnd + 4 + len;
      if (buf.length < total) break;
      const body = buf.slice(headerEnd + 4, total).toString('utf8');
      buf = buf.slice(total);
      const msg = JSON.parse(body);
      if (msg.method === 'exit') process.exit(0);
      const resp = session.handleMessage(msg);
      if (resp) send(resp);
    }
  });
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  startStdioServer();
}
