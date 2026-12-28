#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { compileNumanProject, analyzeNuman, getWebMcpTools, generateTypeDeclarations } from '../src/compiler.mjs';
import { breakNuman, replayNuman, whyReplay, prerenderNumanHtml } from '../src/breaker.mjs';
import { formatNuman, fixNuman } from '../src/format.mjs';

const args = process.argv.slice(2);
const cmd = args[0];

function printHelp() {
  console.log(`NUMAN Compiler v0.4.0

Usage:
  numan build <input.numan> [--target wasm|web-component|static-html] [-o <out>]
  numan dev <input.numan> [--port <port>]
  numan check [--json] <input.numan>
  numan test <input.numan>
  numan break <input.numan> [--out <file.numanreplay>]
  numan replay [--compare] <input.numan> <session.numanreplay>
  numan explain <input.numan>
  numan why <input.numan> [<session.numanreplay>] <state_name>
  numan audit [--json] <file.wasm>
  numan fmt <input.numan>
  numan fix <input.numan>
  numan new <dir>
  numan help
`);
}

if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
  printHelp();
  process.exit(0);
}

const isJson = args.includes('--json');
const isHtml = args.includes('--html');
const isCompare = args.includes('--compare');
const getFlag = (flag) => {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : null;
};

const positional = [];
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--json' || args[i] === '--html' || args[i] === '--compare') continue;
  if (args[i] === '-o' || args[i] === '--target' || args[i] === '--out' || args[i] === '--network' || args[i] === '--port') {
    i++;
    continue;
  }
  positional.push(args[i]);
}

const inputPath = positional[0];
if (!inputPath) {
  console.error('Error: missing input file');
  process.exit(1);
}

if (cmd === 'new') {
  const dir = path.resolve(inputPath);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: path.basename(dir),
    version: '0.1.0',
    type: 'module',
    scripts: { test: 'numan test src/main.numan', build: 'numan build src/main.numan -o dist/app.wasm' }
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'src/main.numan'), `state count: i32 = 0\ninvariant "non-negative" count >= 0\n\nfn inc() {\n  count = count + 1\n}\n\ntest "inc increments count" {\n  inc()\n  assert count == 1\n}\n\nview {\n  div {\n    h1 { "Hello {count}" }\n    button(on_click=inc) { "+" }\n  }\n}\n`);
  console.log(`Created NUMAN project in ${path.relative(process.cwd(), dir)}`);
  process.exit(0);
}

const absInput = path.resolve(inputPath);
if (!fs.existsSync(absInput)) {
  console.error(`Error: file not found: ${absInput}`);
  process.exit(1);
}

const readFile = (p) => fs.readFileSync(p, 'utf8');
const resolvePath = (from, rel) => path.resolve(path.dirname(from), rel);

if (cmd === 'audit') {
  const bytes = new Uint8Array(fs.readFileSync(absInput));
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod);
  const exports = WebAssembly.Module.exports(mod);
  const externs = imports.filter((i) => i.module === 'extern').map((i) => i.name);
  const hasNetwork = imports.some((i) => i.name.includes('fetch') || i.name.includes('http'));
  const hasStorage = imports.some((i) => i.name.includes('storage') || i.name.includes('persist'));
  const hasDom = imports.some((i) => i.name === 'create_el');
  if (isJson) {
    console.log(JSON.stringify({
      file: path.relative(process.cwd(), absInput),
      bytes: bytes.length,
      exports: exports.map((e) => e.name),
      imports: imports.map((i) => ({ module: i.module, name: i.name, kind: i.kind })),
      capabilities: { network: hasNetwork, storage: hasStorage, dom: hasDom, extern: externs }
    }, null, 2));
    process.exit(0);
  }
  console.log(`Audit: ${path.relative(process.cwd(), absInput)} (${bytes.length} bytes)`);
  console.log(`  Exports (${exports.length}): ${exports.map((e) => e.name).slice(0, 12).join(', ')}${exports.length > 12 ? ', ...' : ''}`);
  console.log(`  Imports (${imports.length}):`);
  for (const imp of imports) {
    console.log(`    - ${imp.module}.${imp.name} (${imp.kind})`);
  }
  console.log(`  Capabilities: network=${hasNetwork}, storage=${hasStorage}, dom=${hasDom}, extern=[${externs.join(', ')}]`);
  process.exit(0);
}

if (cmd === 'fmt' || cmd === 'fix') {
  const src = readFile(absInput);
  const out = cmd === 'fix' ? fixNuman(src).code : formatNuman(src);
  fs.writeFileSync(absInput, out);
  console.log(`${cmd === 'fix' ? 'Fixed' : 'Formatted'} ${inputPath}`);
  process.exit(0);
}

if (cmd === 'dev') {
  const port = parseInt(getFlag('--port') || '4322', 10);
  const bridgePath = path.resolve(import.meta.dirname, '../runtime/numan-bridge.mjs');
  const clients = new Set();
  const broadcastReload = () => {
    for (const res of clients) {
      res.write('data: reload\n\n');
    }
  };
  let lastBuildError = null;
  let currentWasm = new Uint8Array(0);
  const recompile = () => {
    try {
      const { wasm } = compileNumanProject(absInput, readFile, resolvePath);
      currentWasm = wasm;
      lastBuildError = null;
      console.log(`[numan dev] Compiled ${path.basename(absInput)} (${wasm.length} bytes)`);
    } catch (e) {
      lastBuildError = e.message;
      console.error(`[numan dev] Compile error: ${e.message}`);
    }
  };
  recompile();
  fs.watch(absInput, () => {
    recompile();
    broadcastReload();
  });
  const server = http.createServer((req, res) => {
    if (req.url === '/__numan_reload') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.url === '/numan-bridge.mjs' || req.url === '/numan-bridge.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(fs.readFileSync(bridgePath, 'utf8'));
      return;
    }
    if (req.url === '/app.wasm') {
      res.writeHead(200, { 'Content-Type': 'application/wasm' });
      res.end(currentWasm);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const escHtml = (s) => String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    const errBanner = lastBuildError
      ? `<pre style="background:#7f1d1d;color:#fecaca;padding:1rem;border-radius:8px">${escHtml(lastBuildError)}</pre>`
      : '';
    res.end(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escHtml(path.basename(absInput))} — numan dev</title></head>
<body>
  ${errBanner}
  <div id="numan-root"></div>
  <script type="module">
    import { mountNuman } from '/numan-bridge.mjs';
    mountNuman('/app.wasm', document.getElementById('numan-root'));
    new EventSource('/__numan_reload').onmessage = () => location.reload();
  </script>
</body></html>`);
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[numan dev] Watching ${inputPath} at http://localhost:${port}`);
  });
} else {
const source = readFile(absInput);

try {
  if (cmd === 'test') {
    const { wasm, ir } = compileNumanProject(absInput, readFile, resolvePath);
    if (ir.tests.length === 0) {
      console.log(`No inline tests found in ${inputPath}`);
      process.exit(0);
    }
    let failed = 0;
    for (const t of ir.tests) {
      let lastPanic = null;
      let instRef = null;
      const noop = () => 0;
      const writeEmptyStr = () => {
        if (!instRef) return 0;
        const p = instRef.exports.__numan_alloc(4);
        new DataView(instRef.exports.memory.buffer).setInt32(p, 0, true);
        return p;
      };
      const env = {
        create_el: noop, set_attr: noop, append: noop, create_text: noop,
        create_slot: noop, update_slot: noop, on_click: noop, create_if_slot: noop,
        update_if_slot: noop, create_slot_f64: noop, update_slot_f64: noop,
        create_slot_str: noop, update_slot_str: noop, create_for_slot: noop,
        clear_for_slot: () => 1, register_attr_slot: noop, update_attr_str: noop,
        update_attr_i32: noop, on_click_arg: noop, on_input: noop, on_submit: noop,
        create_text_str: noop, create_text_i32: noop, create_text_f64: noop,
        set_prop_bool: noop, on_change_arg: noop, set_attr_str_ptr: noop,
        can_undo: noop, can_redo: noop, on_history_click: noop, inject_style: noop,
        i32_to_str: writeEmptyStr, f64_to_str: writeEmptyStr, bool_to_str: writeEmptyStr,
        spawn_worker_0: noop, spawn_worker_1: noop,
        begin_keyed_for: noop, enter_keyed_row: () => 1, end_keyed_for: noop,
        load_persist_i32: (_kp, _kl, defVal) => defVal, save_persist_i32: noop,
        load_persist_str: (_kp, _kl, defPtr) => defPtr, save_persist_str: noop,
        set_timeout: noop, set_interval: noop, fetch_text_cb: noop,
        get_route: writeEmptyStr, set_route: noop,
        numan_panic: (code, line, a, b) => { lastPanic = { code, line, a, b }; }
      };
      const { instance } = await WebAssembly.instantiate(wasm, { env });
      instRef = instance;
      instance.exports.__numan_init(0);
      try {
        instance.exports[`__numan_test_${t.id}`]();
        console.log(`  ✓ ${t.name}`);
      } catch {
        failed++;
        console.log(`  ✗ ${t.name} (panic code ${lastPanic?.code ?? 0} @L${lastPanic?.line ?? t.line})`);
      }
    }
    console.log(`${ir.tests.length - failed}/${ir.tests.length} tests passed`);
    process.exit(failed > 0 ? 1 : 0);
  }

  if (cmd === 'check') {
    const { wasm, ir } = compileNumanProject(absInput, readFile, resolvePath);
    if (ir.persists.length > 0) {
      const numanLock = path.join(path.dirname(absInput), 'numan.schema.lock');
      const legacyLock = path.join(path.dirname(absInput), 'numan.schema.lock');
      const lockPath = fs.existsSync(legacyLock) && !fs.existsSync(numanLock) ? legacyLock : numanLock;
      const prev = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, 'utf8')) : {};
      for (const p of ir.persists) {
        const entry = prev[p.key];
        if (entry && entry.schemaSig !== p.schemaSig && entry.version === p.version) {
          throw new Error(`[N0401] Schema changed for persisted state '${p.stateName}' ('${p.key}') without bumping version ${p.version}`);
        }
        prev[p.key] = { version: p.version, schemaSig: p.schemaSig };
      }
      fs.writeFileSync(lockPath, JSON.stringify(prev, null, 2));
    }
    if (isJson) {
      console.log(JSON.stringify({
        ok: true,
        wasmBytes: wasm.length,
        states: ir.states.size,
        functions: ir.functions.size,
        invariants: ir.invariants.length,
        slots: ir.slots.length,
        agentTools: getWebMcpTools(ir),
        warnings: ir.warnings || [],
        errors: []
      }, null, 2));
    } else {
      console.log(`OK: ${inputPath} (${wasm.length} bytes Wasm, ${ir.states.size} states, ${ir.invariants.length} invariants, ${ir.slots.length} slots)`);
      for (const w of ir.warnings || []) {
        console.warn(`  Warning [${w.code}] line ${w.line}: ${w.message}`);
      }
    }
    process.exit(0);
  }

  if (cmd === 'build') {
    const target = getFlag('--target') || 'wasm';
    const { wasm, ir } = compileNumanProject(absInput, readFile, resolvePath);
    if (target === 'static-html') {
      const outFlag = getFlag('-o');
      const outPath = outFlag ? path.resolve(outFlag) : absInput.replace(/\.(?:numan|volt)$/, '.html');
      const bridgePath = path.resolve(import.meta.dirname, '../runtime/numan-bridge.mjs');
      const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
      const b64 = Buffer.from(wasm).toString('base64');
      const prerendered = await prerenderNumanHtml(wasm);
      const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${path.basename(absInput).replace(/\.(?:numan|volt)$/, '')} — NUMAN App</title></head>
<body>
  <div id="numan-root">${prerendered}</div>
  <script type="module">
${bridgeSrc}
const b64 = "${b64}";
const bin = atob(b64);
const bytes = new Uint8Array(bin.length);
for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
const root = document.getElementById('numan-root');
root.textContent = '';
mountNumanBytes(bytes, root);
  </script>
</body>
</html>`;
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, html);
      console.log(`Built static HTML -> ${path.relative(process.cwd(), outPath)} (${html.length} bytes, embedded Wasm=${wasm.length} bytes)`);
      process.exit(0);
    }

    if (target === 'web-component') {
      const baseName = path.basename(absInput).replace(/\.(?:numan|volt)$/, '').toLowerCase().replace(/[^a-z0-9-]/g, '-');
      const tagName = `numan-${baseName}`;
      const outFlag = getFlag('-o');
      const outPath = outFlag ? path.resolve(outFlag) : absInput.replace(/\.(?:numan|volt)$/, '-widget.js');
      const bridgePath = path.resolve(import.meta.dirname, '../runtime/numan-bridge.mjs');
      const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');
      const b64 = Buffer.from(wasm).toString('base64');
      const bundle = `// Generated by NUMAN Compiler (--target web-component)\n${bridgeSrc}\n
const WASM_B64 = "${b64}";
const AGENT_TOOLS = ${JSON.stringify(getWebMcpTools(ir))};
function decodeB64(str) {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
class NumanWidget extends HTMLElement {
  getAgentTools() {
    return AGENT_TOOLS;
  }
  async connectedCallback() {
    if (this._mounted) return;
    this._mounted = true;
    const shadow = this.attachShadow({ mode: 'open' });
    const allowAttr = this.getAttribute('allow');
    const mountOpts = { storagePrefix: '${tagName}:' };
    if (allowAttr !== null) mountOpts.allow = allowAttr;
    this._numan = await mountNumanBytes(decodeB64(WASM_B64), shadow, mountOpts);
    if (typeof navigator !== 'undefined' && navigator.modelContext && typeof navigator.modelContext.registerTool === 'function') {
      for (const tool of AGENT_TOOLS) {
        navigator.modelContext.registerTool({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          execute: async (input = {}) => {
            const args = tool.inputSchema.required.map((k) => input[k]);
            if (tool.requiresConfirmation) {
              const prev = this._numan.preview(tool.name, ...args);
              if (!prev.ok) return { ok: false, error: prev.error };
              if (typeof confirm === 'function' && !confirm(\`Allow agent action "\${tool.name}"?\`)) {
                return { ok: false, cancelled: true };
              }
            }
            return this._numan.runTransaction(tool.name, () => this._numan.exports[tool.name](...args), args);
          }
        });
      }
    }
  }
}
if (!customElements.get('${tagName}')) {
  customElements.define('${tagName}', NumanWidget);
}
export { NumanWidget, AGENT_TOOLS };
`;
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, bundle);
      const dtsPath = outPath.replace(/\.m?js$/, '.d.ts');
      fs.writeFileSync(dtsPath, generateTypeDeclarations(ir, tagName));
      console.log(`Built Web Component <${tagName}> -> ${path.relative(process.cwd(), outPath)} (${bundle.length} bytes, embedded Wasm=${wasm.length} bytes, d.ts=${path.basename(dtsPath)})`);
      process.exit(0);
    }

    const outFlag = getFlag('-o');
    const outPath = outFlag ? path.resolve(outFlag) : absInput.replace(/\.(?:numan|volt)$/, '.wasm');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, wasm);
    const fnMap = {};
    for (const [name, fn] of ir.functions.entries()) {
      if (!name.startsWith('__')) fnMap[name] = { line: fn.line, col: fn.col || 1 };
    }
    const sourceMap = {
      version: 3,
      file: path.basename(outPath),
      sources: [path.relative(path.dirname(outPath), absInput).replace(/\\/g, '/')],
      functions: fnMap,
      invariants: ir.invariants.map((inv) => ({ id: inv.id, message: inv.message, line: inv.line }))
    };
    fs.writeFileSync(`${outPath}.map.json`, JSON.stringify(sourceMap, null, 2));
    console.log(`Built ${path.relative(process.cwd(), outPath)} (${wasm.length} bytes)`);
    process.exit(0);
  }

  if (cmd === 'why') {
    if (positional[2] || (positional[1] && (positional[1].endsWith('.numanreplay') || positional[1].endsWith('.numanreplay')))) {
      const replayPath = positional[1];
      const stateName = positional[2];
      if (!stateName) {
        console.error('Error: missing state name');
        process.exit(1);
      }
      const replay = JSON.parse(readFile(path.resolve(replayPath)));
      const trace = await whyReplay(source, replay, stateName);
      console.log(`Why '${trace.stateName}' (${trace.varType}) in ${replayPath}: initial=${JSON.stringify(trace.initialValue)}`);
      if (trace.changes.length === 0) {
        console.log('  (no events modified this state)');
      } else {
        for (const ch of trace.changes) {
          const callStr = `${ch.fn}(${ch.args.map((a) => JSON.stringify(a)).join(', ')})`;
          if (ch.rolledBack) {
            console.log(`  step ${ch.step}: ${callStr} @L${ch.line} -> ROLLED BACK (${ch.error?.message || 'panic'}), stayed ${JSON.stringify(ch.before)}`);
          } else {
            console.log(`  step ${ch.step}: ${callStr} @L${ch.line} -> ${JSON.stringify(ch.before)} -> ${JSON.stringify(ch.after)}`);
          }
        }
      }
      console.log(`  final=${JSON.stringify(trace.finalValue)}`);
      process.exit(0);
    }

    const stateName = positional[1];
    if (!stateName) {
      console.error('Error: missing state name');
      process.exit(1);
    }
    const ir = analyzeNuman(source);
    if (!ir.states.has(stateName)) {
      console.error(`Error: unknown state '${stateName}'`);
      process.exit(1);
    }
    const st = ir.states.get(stateName);
    console.log(`Why '${stateName}' (${st.varType}):`);
    for (const [fnName, writes] of ir.fnMutatedStates.entries()) {
      if (writes.has(stateName)) {
        const fn = ir.functions.get(fnName);
        console.log(`  mutated by fn ${fnName}() @L${fn.line}`);
      }
    }
    for (const id of ir.stateToSlots.get(stateName) || []) {
      const sl = ir.slots[id];
      console.log(`  affects UI ${sl.kind}#${id} @L${sl.line}`);
    }
    for (const inv of ir.invariants) {
      if (inv.deps.has(stateName)) {
        console.log(`  checked by invariant "${inv.message}" @L${inv.line}`);
      }
    }
    process.exit(0);
  }

  if (cmd === 'explain') {
    const ir = analyzeNuman(source);
    if (isHtml) {
      const rows = Array.from(ir.states.entries()).map(([name, st]) => {
        const muts = Array.from(ir.fnMutatedStates.entries()).filter(([, w]) => w.has(name)).map(([f]) => f);
        const slots = (ir.stateToSlots.get(name) || []).map((id) => `${ir.slots[id].kind}#${id}@L${ir.slots[id].line}`);
        return `<tr><td><b>${name}</b></td><td><code>${st.varType}</code></td><td>${muts.join(', ') || '—'}</td><td>${slots.join(', ') || '—'}</td></tr>`;
      }).join('\n');
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>NUMAN Explain: ${inputPath}</title><style>body{font-family:system-ui;background:#0f172a;color:#e2e8f0;padding:2rem}table{border-collapse:collapse;width:100%}th,td{border:1px solid #334155;padding:0.6rem;text-align:left}th{background:#1e293b;color:#38bdf8}</style></head><body><h1>Reactivity Graph: ${inputPath}</h1><table><tr><th>State</th><th>Type</th><th>Mutated By</th><th>Updates UI Slots</th></tr>${rows}</table></body></html>`;
      const outPath = getFlag('-o') ? path.resolve(getFlag('-o')) : absInput.replace(/\.(?:numan|volt)$/, '-explain.html');
      fs.writeFileSync(outPath, html);
      console.log(`Wrote HTML reactivity report to ${path.relative(process.cwd(), outPath)}`);
      process.exit(0);
    }
    console.log(`Reactivity Report: ${inputPath}`);
    console.log(`  States (${ir.states.size}):`);
    for (const [name, st] of ir.states.entries()) {
      const mutators = [];
      for (const [fnName, writes] of ir.fnMutatedStates.entries()) {
        if (writes.has(name)) mutators.push(fnName);
      }
      const slotIds = ir.stateToSlots.get(name) || [];
      const slotDesc = slotIds.map((id) => `${ir.slots[id].kind}#${id}@L${ir.slots[id].line}`).join(', ');
      console.log(`    ${name}: ${st.varType}`);
      console.log(`      mutated by: ${mutators.length ? mutators.join(', ') : '(none)'}`);
      console.log(`      updates:    ${slotDesc || '(none)'}`);
    }
    if (ir.invariants.length > 0) {
      console.log(`  Invariants (${ir.invariants.length}):`);
      for (const inv of ir.invariants) {
        console.log(`    - "${inv.message}" @L${inv.line} (deps: ${Array.from(inv.deps).join(', ')})`);
      }
    }
    process.exit(0);
  }

  if (cmd === 'break') {
    const networkChaos = getFlag('--network') === 'chaos';
    const res = await breakNuman(source, { networkChaos });
    if (res.broken) {
      console.log(`✗ ${res.error.message}`);
      console.log(`  Minimal failing sequence (${res.steps.length} steps, found in ${res.tested} runs):`);
      res.steps.forEach((s, idx) => {
        console.log(`    ${idx + 1}. ${s.fn}(${s.args.map((a) => JSON.stringify(a)).join(', ')})`);
      });
      const outFile = getFlag('--out');
      if (outFile) {
        const absOut = path.resolve(outFile);
        fs.writeFileSync(absOut, JSON.stringify(res.replay, null, 2));
        console.log(`  Saved replay to ${path.relative(process.cwd(), absOut)}`);
      }
      process.exit(1);
    } else {
      console.log(`✓ No failure found in ${res.tested} randomized runs.`);
      process.exit(0);
    }
  }

  if (cmd === 'replay') {
    const replayPath = positional[1];
    if (!replayPath) {
      console.error('Error: missing .numanreplay file');
      process.exit(1);
    }
    const replay = JSON.parse(readFile(path.resolve(replayPath)));
    const res = await replayNuman(source, replay);
    if (isCompare) {
      const expectedFail = Boolean(replay.error);
      const sameOutcome = res.failed === expectedFail && (!expectedFail || res.error?.code === replay.error?.code);
      if (sameOutcome) {
        console.log(`MATCH: replay outcome matches recorded session (${res.stepsRun} steps)`);
        process.exit(0);
      } else {
        console.log(`DIFF: expected ${expectedFail ? replay.error.message : 'success'}, got ${res.failed ? res.error.message : 'success'}`);
        process.exit(1);
      }
    }
    if (res.failed) {
      console.log(`Reproduced failure at step ${res.stepsRun}/${replay.steps.length}: ${res.error.message}`);
      process.exit(0);
    } else {
      console.log(`Completed ${res.stepsRun} steps without failure.`);
      process.exit(0);
    }
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
} catch (err) {
  if (isJson) {
    console.log(JSON.stringify({
      ok: false,
      errors: [{
        code: err.code || 'N0001',
        message: err.rawMessage || err.message,
        line: err.line || 0,
        col: err.col || 1
      }]
    }, null, 2));
  } else {
    console.error(`Compile error: ${err.message}`);
  }
  process.exit(1);
}
}
