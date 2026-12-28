import assert from 'node:assert/strict';
import { compileNuman } from '../src/compiler.mjs';

const COUNT = Number(process.env.NUMAN_FUZZ_COUNT || 5000);
let seed = 1337;
const rand = (n) => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed % n;
};
const pick = (arr) => arr[rand(arr.length)];

const ops = ['+', '-', '*'];
const cmps = ['>=', '<=', '==', '!=', '<', '>'];

function createFuzzEnv(wasmRef) {
  const noop = () => 0;
  const encoder = new TextEncoder();
  const writeLenStr = (text) => {
    const bytes = encoder.encode(text);
    const ptr = wasmRef.exports.__numan_alloc(4 + bytes.length);
    new DataView(wasmRef.memory.buffer).setInt32(ptr, bytes.length, true);
    new Uint8Array(wasmRef.memory.buffer, ptr + 4, bytes.length).set(bytes);
    return ptr;
  };
  return new Proxy(
    {
      i32_to_str: (v) => writeLenStr(String(v)),
      f64_to_str: (v) => writeLenStr(String(v)),
      bool_to_str: (v) => writeLenStr(v ? 'true' : 'false'),
      get_route: () => writeLenStr('/'),
      load_persist_str: (_k, _l, d) => d,
      load_persist_i32: (_k, _l, d) => d
    },
    { get: (target, prop) => (prop in target ? target[prop] : noop) }
  );
}

let runtimeVerified = 0;

for (let i = 0; i < COUNT; i++) {
  const op = pick(ops);
  const cmp = pick(cmps);
  const initA = rand(50);
  const initB = 1 + rand(50);
  const stepVal = 1 + rand(10);

  const useEnum = rand(2) === 1;
  const useMap = rand(2) === 1;
  const useLambdaList = rand(2) === 1;
  const useFirstClassFn = rand(2) === 1;
  const useAsync = rand(2) === 1;
  const useNestedFor = rand(2) === 1;
  const useIf = rand(2) === 1;
  const useLoop = rand(2) === 1;
  const useInvariant = rand(2) === 1;

  const src = `
enum Mode { Idle, Active, Done }
struct Pair { x: i32, y: i32 }
struct Group { items: List<i32> }

state a: i32 = ${initA}
state b: i32 = ${initB}
state label: str = "fuzz"
state mode: Mode = Mode.Idle
state nums: List<i32> = [1, 2, 3]
state pairs: List<Pair> = []
${useMap ? 'state scores: Map<str, i32> = {}' : ''}
${useNestedFor ? 'state groups: List<Group> = []' : ''}
${useInvariant ? `invariant "bounds" a ${cmp} -1000000 || true` : ''}

${useFirstClassFn ? `
fn applyOp(f: fn(i32) -> i32, x: i32) -> i32 {
  return f(x)
}
` : ''}

${useAsync ? `
async fn fetchStep(flag: bool) {
  label = "fetching"
  if flag {
    let r1 = await fetch_text("/api/a")
    label = match r1 { Ok(s) => s, Err(e) => e }
  } else {
    let r2 = await fetch_text("/api/b")
    label = match r2 { Ok(s) => s, Err(e) => e }
  }
}
` : ''}

fn act(v: i32) {
  let tmp: i32 = (a ${op} v) + ${stepVal}
  ${useIf ? 'if tmp > 0 { a = tmp } else { b = b + 1 }' : 'a = tmp'}
  ${useLoop ? 'let k: i32 = 0\n  while k < 3 { b = b + 1\n  k = k + 1 }' : ''}
  ${useEnum ? `
  let mScore: i32 = match mode {
    Mode.Idle => 1,
    Mode.Active => 2,
    Mode.Done => 3
  }
  b = b + mScore
  ` : ''}
  ${useMap ? `
  scores.set("k", a)
  let found: Option<i32> = scores.get("k")
  let mv: i32 = match found { Some(val) => val, None => 0 }
  b = b + (mv * 0)
  ` : ''}
  ${useLambdaList ? `
  let mapped: List<i32> = nums.map((x) => x + 1)
  let filtered: List<i32> = mapped.filter((x) => x > 1)
  let firstHit: Option<i32> = filtered.find((x) => x == 2)
  let fv: i32 = match firstHit { Some(val) => val, None => 0 }
  b = b + fv
  ` : ''}
  ${useFirstClassFn ? `
  a = applyOp((x) => x + 1, a)
  ` : ''}
  pairs.push(Pair { x: a, y: b })
  label = "a={a},b={b}"
}

view {
  div {
    p { "{label} / {a} / {b}" }
    for it in pairs key it.x {
      span { {it.y} }
    }
    ${useNestedFor ? `
    for g in groups {
      div {
        for x in g.items {
          span { {x} }
        }
      }
    }
    ` : ''}
  }
}
`;

  const wasm = compileNuman(src);
  assert.equal(WebAssembly.validate(wasm), true, `Fuzzed program #${i} failed WebAssembly.validate()`);

  if (i % 10 === 0) {
    const wasmRef = { memory: null, exports: null };
    const env = createFuzzEnv(wasmRef);
    const { instance } = await WebAssembly.instantiate(wasm, { env });
    wasmRef.exports = instance.exports;
    wasmRef.memory = instance.exports.memory;
    instance.exports.__numan_init(0);
    instance.exports.act(rand(20));
    instance.exports.__numan_gc();
    runtimeVerified++;
  }
}

console.log(`Fuzz OK: ${COUNT}/${COUNT} grammar-fuzzed programs passed WebAssembly.validate() (${runtimeVerified} instantiated & executed)`);
