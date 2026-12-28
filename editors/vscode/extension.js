const vscode = require('vscode');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

function activate(context) {
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
  const localLsp = path.join(workspaceRoot, 'bin', 'numan-lsp.mjs');
  const bundledLsp = path.resolve(__dirname, '../../bin/numan-lsp.mjs');
  const lspScript = fs.existsSync(localLsp) ? localLsp : bundledLsp;

  const proc = fs.existsSync(lspScript)
    ? spawn('node', [lspScript], { stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn('numan-lsp', [], { stdio: ['pipe', 'pipe', 'pipe'], shell: true });

  const diagnostics = vscode.languages.createDiagnosticCollection('numan');
  context.subscriptions.push(diagnostics);

  let nextId = 1;
  const pending = new Map();
  let buf = Buffer.alloc(0);

  const send = (msg) => {
    const json = JSON.stringify(msg);
    const bytes = Buffer.byteLength(json, 'utf8');
    proc.stdin.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  };

  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      send({ jsonrpc: '2.0', id, method, params });
    });

  proc.stdout.on('data', (chunk) => {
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
      const msg = JSON.parse(buf.slice(headerEnd + 4, total).toString('utf8'));
      buf = buf.slice(total);

      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg.result);
      } else if (msg.method === 'textDocument/publishDiagnostics') {
        const uri = vscode.Uri.parse(msg.params.uri);
        const list = (msg.params.diagnostics || []).map((d) => {
          const range = new vscode.Range(
            d.range.start.line, d.range.start.character,
            d.range.end.line, d.range.end.character
          );
          const sev = d.severity === 2 ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error;
          const diag = new vscode.Diagnostic(range, d.message, sev);
          diag.code = d.code;
          diag.source = 'numan';
          return diag;
        });
        diagnostics.set(uri, list);
      }
    }
  });

  request('initialize', { processId: process.pid, rootUri: workspaceRoot ? vscode.Uri.file(workspaceRoot).toString() : null });

  const syncDoc = (doc, method) => {
    if (doc.languageId !== 'numan') return;
    if (method === 'didOpen') {
      send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: doc.uri.toString(), languageId: 'numan', version: doc.version, text: doc.getText() } } });
    } else {
      send({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri: doc.uri.toString(), version: doc.version }, contentChanges: [{ text: doc.getText() }] } });
    }
  };

  vscode.workspace.textDocuments.forEach((d) => syncDoc(d, 'didOpen'));
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((d) => syncDoc(d, 'didOpen')),
    vscode.workspace.onDidChangeTextDocument((e) => syncDoc(e.document, 'didChange')),
    vscode.languages.registerCompletionItemProvider('numan', {
      async provideCompletionItems(doc, pos) {
        const res = await request('textDocument/completion', {
          textDocument: { uri: doc.uri.toString() },
          position: { line: pos.line, character: pos.character }
        });
        return (res || []).map((item) => {
          const ci = new vscode.CompletionItem(item.label, item.kind);
          if (item.detail) ci.detail = item.detail;
          return ci;
        });
      }
    }, '.', ':'),
    vscode.languages.registerDefinitionProvider('numan', {
      async provideDefinition(doc, pos) {
        const res = await request('textDocument/definition', {
          textDocument: { uri: doc.uri.toString() },
          position: { line: pos.line, character: pos.character }
        });
        if (!res) return null;
        return new vscode.Location(
          vscode.Uri.parse(res.uri),
          new vscode.Range(res.range.start.line, res.range.start.character, res.range.end.line, res.range.end.character)
        );
      }
    }),
    vscode.languages.registerHoverProvider('numan', {
      async provideHover(doc, pos) {
        const res = await request('textDocument/hover', {
          textDocument: { uri: doc.uri.toString() },
          position: { line: pos.line, character: pos.character }
        });
        if (!res?.contents?.value) return null;
        return new vscode.Hover(new vscode.MarkdownString(res.contents.value));
      }
    }),
    vscode.languages.registerRenameProvider('numan', {
      async provideRenameEdits(doc, pos, newName) {
        const res = await request('textDocument/rename', {
          textDocument: { uri: doc.uri.toString() },
          position: { line: pos.line, character: pos.character },
          newName
        });
        if (!res?.changes) return null;
        const edit = new vscode.WorkspaceEdit();
        for (const [uriStr, edits] of Object.entries(res.changes)) {
          const uri = vscode.Uri.parse(uriStr);
          for (const e of edits) {
            edit.replace(uri, new vscode.Range(e.range.start.line, e.range.start.character, e.range.end.line, e.range.end.character), e.newText);
          }
        }
        return edit;
      }
    }),
    { dispose: () => { send({ jsonrpc: '2.0', method: 'exit' }); proc.kill(); } }
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
