import { compileVolt } from '../../src/compiler.mjs';

/**
 * Vite plugin for importing `.volt` files directly:
 *   import mountApp from './App.volt'
 *   mountApp(document.getElementById('app'))
 */
export default function voltPlugin() {
  return {
    name: 'vite-plugin-volt',
    transform(code, id) {
      if (!id.endsWith('.numan') && !id.endsWith('.volt')) return null;
      const wasm = compileVolt(code);
      const b64 = Buffer.from(wasm).toString('base64');
      return {
        code: `
import { mountVoltBytes } from 'volt-lang/runtime/volt-bridge.mjs';
const b64 = "${b64}";
const bin = atob(b64);
const bytes = new Uint8Array(bin.length);
for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
export default function mount(root, options) {
  return mountVoltBytes(bytes, root, options);
}
`,
        map: null
      };
    }
  };
}
