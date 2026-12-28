import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { compileNuman } from './src/compiler.mjs';

const ROOT = path.resolve(import.meta.dirname);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.volt': 'text/plain; charset=utf-8',
  '.numan': 'text/plain; charset=utf-8'
};

fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
const counterWasm = compileNuman(fs.readFileSync(path.join(ROOT, 'examples/counter.numan'), 'utf8'));
const todoWasm = compileNuman(fs.readFileSync(path.join(ROOT, 'examples/todo.numan'), 'utf8'));
const cartWasm = compileNuman(fs.readFileSync(path.join(ROOT, 'examples/cart.numan'), 'utf8'));
fs.writeFileSync(path.join(ROOT, 'dist/counter.wasm'), counterWasm);
fs.writeFileSync(path.join(ROOT, 'dist/todo.wasm'), todoWasm);
fs.writeFileSync(path.join(ROOT, 'dist/cart.wasm'), cartWasm);

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  const urlPath =
    cleanUrl === '/' ? '/examples/index.html' :
    cleanUrl === '/landing' ? '/examples/landing.html' :
    cleanUrl === '/playground' ? '/examples/playground.html' :
    cleanUrl === '/tutorial' ? '/examples/tutorial.html' :
    cleanUrl === '/widget' ? '/examples/widget.html' :
    cleanUrl;
  const filePath = path.resolve(ROOT, '.' + urlPath);
  const rel = path.relative(ROOT, filePath);
  const hasHiddenSegment = rel.split(/[\\/]/).some((seg) => seg.startsWith('.'));
  if (
    rel.startsWith('..') ||
    path.isAbsolute(rel) ||
    hasHiddenSegment ||
    !fs.existsSync(filePath) ||
    fs.statSync(filePath).isDirectory()
  ) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(4321, '127.0.0.1', () => {
  console.log(
    `NUMAN v0.4 server at http://localhost:4321 (landing: /landing | playground: /playground | counter=${counterWasm.length}B, todo=${todoWasm.length}B, cart=${cartWasm.length}B)`
  );
});
