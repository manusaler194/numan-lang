<div align="center">

# NUMAN (`numan-lang`)

**Declare what must never happen — NUMAN tries to break it, and rolls back any violation.**

A small, zero-dependency UI language that compiles directly to WebAssembly (`.wasm`) with atomic event transactions, invariants, automatic rollback, 1-line Undo/Redo, and `numan break`.

![Version](https://img.shields.io/badge/version-0.4.0-0ea5e9)
![License: MIT](https://img.shields.io/badge/license-MIT-22c55e)
![Dependencies](https://img.shields.io/badge/dependencies-0-8b5cf6)
![Target: WebAssembly](https://img.shields.io/badge/target-WebAssembly-f59e0b)
![Tests: 37 suites](https://img.shields.io/badge/tests-37%20suites%20passing-10b981)
![Fuzzer: 5k programs](https://img.shields.io/badge/fuzz-5%2C000%2F5%2C000%20valid-06b6d4)

**[Try Live Playground](https://manusaler194.github.io/numan-lang/playground/)** ·
**[Landing](https://manusaler194.github.io/numan-lang/)** ·
**[Interactive Tour](https://manusaler194.github.io/numan-lang/tutorial/)** ·
**[Web Component](https://manusaler194.github.io/numan-lang/widget/)** ·
**[3-Col Benchmark](https://manusaler194.github.io/numan-lang/demos/)**

</div>

---

![NUMAN Browser Playground & numan break](docs/playground-preview.png)

## Why NUMAN?

In traditional UI frameworks, if an event handler fails halfway through or leaves business logic in an invalid state, **the UI is left corrupted**.

NUMAN treats every UI event as a **database-style atomic transaction**:

```volt
history limit 50

state items: List<i32> = []
state coupon: i32 = 0
state total: i32 = 0

invariant "total >= 0" total >= 0
```

1. **Snapshot:** Before any event runs, NUMAN snapshots `state` globals and the active heap.
2. **Buffer:** DOM mutations are buffered (never applied mid-event).
3. **Verify & Rollback:** If an `invariant` fails, an index goes out of bounds, or division by zero occurs, **the entire event rolls back byte-for-byte** — state and DOM remain untouched.
4. **Hunt bugs automatically:** `numan break` searches for the shortest event sequence that violates your invariants — **with zero tests written**.

```bash
$ npm run break

✗ Invariant violated at line 27: "total >= 0"
  Minimal failing sequence (2 steps, found in 5 runs):
    1. add_item_10()
    2. add_item(2147483647)
```

---

## Try It in 10 Seconds

```bash
npm run dev
```

| Route | What's there |
|---|---|
| `http://localhost:4321/playground` | **In-Browser Wasm Compiler**, `⚡ Break it!`, and **Watch Rollback Live** |
| `http://localhost:4321/landing` | Overview & 10-second pitch |
| `http://localhost:4321/tutorial` | Interactive Tour of NUMAN |
| `http://localhost:4321/widget` | Isolated Shadow DOM `<numan-cart>` Web Component |
| `http://localhost:4321` | Live Demos & Honest 3-Column Benchmark |

---

## Core Features (`v0.4.0`)

### Safety & Transactions
- **Atomic Event Transactions:** Byte-for-byte state + heap snapshot and rollback on any panic (`[1]` out-of-bounds, `[2]` div/mod by zero, `[3]` invariant violation, `[4]` memory budget exceeded, `[5]` assertion failed, `[6]` security policy blocked).
- **Buffered & Binary DOM Updates:** DOM mutations flush only when an event succeeds; `if` blocks mount/unmount cleanly with comment anchors; `for ... key` reuses DOM rows and recycles node IDs.
- **Native Undo / Redo & `preview()`:** Add `history limit N` for built-in `undo`, `redo`, `can_undo()`, `can_redo()`, and speculative `preview fn(...)` expressions.
- **Guided `numan break` & Deterministic Replay:** Uses boundary value pools, invariant-focused weighting, and corpus mutation (plus `--network chaos`) to find and shrink failing sequences, and `numan replay` / `numan why` to reproduce and trace state changes.

### Language & Runtime
- **Types:** `i32`, `f64`, `bool`, `str` (with `{expr}` interpolation), `List<T>`, `Map<K, V>` (open-addressing hash table with FNV-1a/Knuth hashing & automatic rehash, tree-shaken when unused), `Option<T>`, `Result<T, E>`, `struct`, `enum` with exhaustive `match`, and first-class `fn(T) -> R` (`call_indirect`).
- **Lambdas:** `(x) => expr` and `(a, b) => expr` — zero-overhead inline loops on `List<T>` (`.map`, `.filter`, `.any`, `.all`, `.count`, `.find` with outer capture) and first-class function values.
- **Transactional `async fn` / `await`:** Supports sequential, `if`/`else`, and `while` control flow over `fetch_text(url)`, lowering each phase into independent atomic transactions.
- **Pure Web Workers:** `worker fn` enforces compile-time purity (`[N0390]`) and runs off the main thread via `spawn fn(arg) then callback`.
- **Components & Styling:** Reusable components with local state, bounded recursive components (`if`-guarded, configurable `max_depth`), scoped `style { ... }`, `extern fn` JS interop, multi-file `import`, `persist` + `migrate` (`numan.schema.lock`), `budget { wasm_size, memory }`, and inline `test "..." { assert ... }`.
- **Dynamic Disjoint Copying GC:** Runs between events and at intra-event loop safepoints (with typed shadow-root globals), growing `semiSize` dynamically and preventing overlapping copies even on large single-event allocations.

---

## Tooling & Ecosystem

| Tool | Location | Capabilities |
|---|---|---|
| **CLI (`numan`)** | [`bin/numan.mjs`](bin/numan.mjs) | `build` (`wasm`, `web-component`, `static-html`), `dev`, `check [--json]`, `test`, `break [--network chaos]`, `replay`, `explain [--html]`, `why`, `audit`, `fmt`, `fix`, `new` |
| **LSP Server (`numan-lsp`)** | [`bin/numan-lsp.mjs`](bin/numan-lsp.mjs) | Diagnostics, completion, go-to-definition, hover, rename, formatting, quick-fix code actions, document symbols |
| **VS Code Extension** | [`editors/vscode/`](editors/vscode/) | TextMate syntax highlighting for `.numan` / `.volt` + LSP client |
| **Vite Plugin** | [`packages/vite-plugin-numan/`](packages/vite-plugin-numan/) | Direct `.numan`/`.volt` imports, recursive `import` watching (`addWatchFile`), HMR |
| **Browser Compiler** | [`src/compiler.mjs`](src/compiler.mjs) | `src/` has **zero Node.js dependencies** — compiles & runs `numan break` directly in the browser |

---

## Binary Sizes & Honest Benchmarks

Compiled with `npm run build`:

| Example | Compiled `.wasm` Size |
|---|---|
| `examples/counter.numan` | **3,976 bytes** |
| `examples/todo.numan` | **5,768 bytes** |
| `examples/cart.numan` | **6,161 bytes** |
| `dist/cart-widget.js` | **45,188 bytes** (standalone Shadow DOM Web Component + `.d.ts`) |

Run `npm test` to reproduce the **3-column benchmark** (100,000 increments) in Node, or open `http://localhost:4321` in your browser:

1. **NUMAN Wasm (batched)** — ~0.3–0.4 ms
2. **Plain JS (same batching)** — ~0.8 ms (apples-to-apples comparison)
3. **Naive unbatched JS VDOM** — ~15–19 ms (illustrative only)

> NUMAN is **not** magically faster than plain batched JS for raw DOM writes (every DOM call still crosses the Wasm/JS boundary). Its advantage is **transactional safety, invariants, automatic rollback, Undo/Redo, and `numan break`**.

---

## Quick Commands

```bash
npm test                                      # 37 test suites (safety, GC, rollback, breaker, LSP, security, bench)
npm run fuzz                                  # 5,000 grammar-fuzzed programs validated + 500 executed in runtime
npm run build                                 # Build counter.wasm, todo.wasm, cart.wasm, cart-widget.js + .d.ts
npm run break                                 # Automatically find & shrink the cart invariant bug
npm run explain                               # Print static reactivity & invariant graph for examples/todo.numan
npm run audit                                 # Audit compiled .wasm imports & capabilities
```

---

## Security & Documentation

- **Hardened Bridge Policy ([`runtime/numan-bridge.mjs`](runtime/numan-bridge.mjs)):** Blocks unsafe tags (`script`, `iframe`, `object`, `embed`, `meta`, `link`, `style`, `template`, `foreignobject`, etc.), `on*` / `srcdoc` attributes, obfuscated/escaped `javascript:` / `vbscript:` / `data:text/html` / `data:image/svg+xml` URLs, unsafe CSS (`@import`, `expression(`, `behavior:`, CSS escapes, external `url()` when network is restricted), arbitrary boolean DOM property writes (`set_prop_bool` allowlist), excessive timers/workers, out-of-bounds Wasm memory reads, and `__numan_alloc` integer wraparound.
- **Note:** External security review for untrusted third-party `.wasm` widgets is still pending before production claims.
- Further reading:
  - [`docs/SPEC.md`](docs/SPEC.md) — Language & execution model specification
  - [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) — Honest scope and current limitations
  - [`docs/MIGRATION_FROM_REACT.md`](docs/MIGRATION_FROM_REACT.md) — Moving mental models from React
  - [`SECURITY.md`](SECURITY.md) & [`CONTRIBUTING.md`](CONTRIBUTING.md)

License: [MIT](LICENSE).
