import assert from 'node:assert/strict';
import { compileVolt } from '../src/compiler.mjs';

const COUNT = Number(process.env.VOLT_FUZZ_COUNT || 5000);
let seed = 1337;
const rand = (n) => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed % n;
};

const ops = ['+', '-', '*'];
const cmps = ['>=', '<=', '==', '!='];

for (let i = 0; i < COUNT; i++) {
  const op = ops[rand(ops.length)];
  const cmp = cmps[rand(cmps.length)];
  const initA = rand(50);
  const initB = 1 + rand(50);
  const stepVal = 1 + rand(10);
  const useIf = rand(2) === 1;
  const useLoop = rand(2) === 1;
  const useInvariant = rand(2) === 1;

  const src = `
struct Pair { x: i32, y: i32 }
state a: i32 = ${initA}
state b: i32 = ${initB}
state items: List<Pair> = []
${useInvariant ? `invariant "bounds" a ${cmp} -1000000 || true` : ''}

fn act(v: i32) {
  let tmp: i32 = (a ${op} v) + ${stepVal}
  ${useIf ? 'if tmp > 0 { a = tmp } else { b = b + 1 }' : 'a = tmp'}
  ${useLoop ? 'let k: i32 = 0\n  while k < 3 { b = b + 1\n  k = k + 1 }' : ''}
  items.push(Pair { x: a, y: b })
}

view {
  div {
    p { "{a} / {b}" }
    for it in items key it.x {
      span { {it.y} }
    }
  }
}
`;
  const wasm = compileVolt(src);
  assert.equal(WebAssembly.validate(wasm), true, `Fuzzed program #${i} failed WebAssembly.validate()`);
}

console.log(`Fuzz OK: ${COUNT}/${COUNT} randomized Volt programs passed WebAssembly.validate()`);
