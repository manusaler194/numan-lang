#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { analyzeVolt } from '../src/compiler.mjs';

const VOLT_KEYWORDS = [
  'state', 'fn', 'component', 'struct', 'enum', 'match', 'view',
  'invariant', 'history', 'limit', 'no_history', 'widget', 'uses',
  'style', 'extern', 'import', 'from', 'persist', 'migrate', 'as', 'version',
  'budget', 'test', 'assert', 'agent', 'action', 'worker', 'spawn', 'then', 'key',
  'let', 'if', 'else', 'while', 'for', 'in', 'return',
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
      const ir = analyzeVolt(text);
      for (const w of ir.warnings || []) {
        const l0 = Math.max(0, (w.line || 1) - 1);
        diagnostics.push({
          range: { start: { line: l0, character: 0 }, end: { line: l0, character: 80 } },
          severity: 2,
          code: w.code || 'W0001',
          source: 'volt',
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
        code: err.code || 'V0001',
        source: 'volt',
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
            renameProvider: true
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
      const items = VOLT_KEYWORDS.map((k) => ({ label: k, kind: 14 }));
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
