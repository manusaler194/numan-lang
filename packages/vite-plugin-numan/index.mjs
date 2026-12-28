import fs from 'node:fs';
import path from 'node:path';
import { compileNumanProject } from '../../src/compiler.mjs';

/**
 * Vite plugin for importing `.numan` / `.volt` files directly:
 *   import mountApp from './App.numan'
 *   mountApp(document.getElementById('app'))
 */
export default function numanPlugin() {
  const isNumanFile = (id) => id.endsWith('.numan') || id.endsWith('.volt');

  return {
    name: 'vite-plugin-numan',
    transform(code, id) {
      if (!isNumanFile(id)) return null;
      const watched = [];
      const readFile = (p) => {
        if (p === id) return code;
        watched.push(p);
        if (typeof this?.addWatchFile === 'function') {
          this.addWatchFile(p);
        }
        return fs.readFileSync(p, 'utf8');
      };
      const resolvePath = (from, rel) => path.resolve(path.dirname(from), rel);
      const { wasm } = compileNumanProject(id, readFile, resolvePath);
      const b64 = Buffer.from(wasm).toString('base64');
      return {
        code: `
import { mountNumanBytes } from 'numan-lang/runtime/numan-bridge.mjs';
const b64 = "${b64}";
const bin = atob(b64);
const bytes = new Uint8Array(bin.length);
for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
export const __numanDeps = ${JSON.stringify(watched)};
export default function mount(root, options) {
  return mountNumanBytes(bytes, root, options);
}
`,
        map: null
      };
    },
    handleHotUpdate({ file, server }) {
      if (!isNumanFile(file)) return;
      server?.ws?.send({ type: 'full-reload', path: '*' });
      return [];
    }
  };
}
