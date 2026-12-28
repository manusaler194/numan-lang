# NUMAN Language (`numan-lang`)

![Version](https://img.shields.io/badge/version-0.4.0-0ea5e9)
![License: MIT](https://img.shields.io/badge/license-MIT-22c55e)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-8b5cf6)
![Target: WebAssembly](https://img.shields.io/badge/target-WebAssembly-f59e0b)

**A small, zero-dependency UI language that compiles directly to WebAssembly (`.wasm`) with atomic event transactions, invariants, automatic rollback, Undo/Redo, and `numan break`.**

> **[Try Live Browser Playground](https://manusaler194.github.io/numan-lang/playground/)** · **[Landing](https://manusaler194.github.io/numan-lang/)** · **[Interactive Tour](https://manusaler194.github.io/numan-lang/tutorial/)** · **[Web Component Widget](https://manusaler194.github.io/numan-lang/widget/)** · **[3-Col Benchmark](https://manusaler194.github.io/numan-lang/demos/)**

![NUMAN Browser Playground & numan break](docs/playground-preview.png)

```volt
history limit 50

state items: List<i32> = []
state coupon: i32 = 0
state total: i32 = 0

invariant "total >= 0" total >= 0
```

If an event violates an invariant, divides by zero, or indexes out of bounds, **the entire event rolls back** — state and DOM remain exactly as before. And `numan break` searches for the shortest event sequence that triggers a failure, with no tests written.

---

## Try It (Zero Install in the Browser)

```bash
npm run dev
```

- **Demos & Honest 3-Column Benchmark:** `http://localhost:4321`
- **Live Browser Playground & `numan break`:** `http://localhost:4321/playground`

---

## Implemented Features (`v0.4.0`)

- **Atomic Event Transactions (I1):** Every event snapshots globals + active heap before running and rolls back byte-for-byte on panic (out-of-bounds, div-by-zero, or invariant violation).
- **Buffered DOM Updates (I3 minimal) & Real `if` Mount/Unmount (D6):** DOM operations flush only if an event succeeds; hidden `if` blocks are removed from the DOM using a comment anchor; `for` clears recycle node IDs via a free-list (D4).
- **Between-Event Copying GC (I2):** Two-semispace precise copying collector triggered between events (only when heap usage crosses threshold).
- **Invariants (`invariant`) & `numan break` (I14, I15, I16):** Declare rules that must hold after every mutating event. `numan break` runs seeded randomized sequences (with optional `--network chaos`) and shrinks failing cases to `.voltreplay`.
- **Native Undo/Redo (`history limit N`) (I5) & `preview()` (I17):** Built-in `undo`, `redo`, `can_undo()`, `can_redo()`, plus `bridge.preview()`.
- **Deterministic Replay (`numan replay`) (I6) & `numan why` (I20):** Reproduces saved `.voltreplay` sessions and traces state mutators/UI dependencies.
- **Types & Language:** `i32`, `f64`, `bool`, `str` (with `{expr}` interpolation), `List<T>`, `Map<K, V>`, `Option<T>`, `Result<T, E>`, `struct`, `enum` with exhaustive `match`, `for ... key` row reuse, `worker fn` + `spawn` (compiler-verified purity), `fetch_text`, `after`/`every` timers, `style { ... }`, `extern fn`, `import`, `persist` (`volt.schema.lock`), `budget { wasm_size, memory }`, and inline `test "..." { assert ... }`.
- **Tooling:**
  - `numan check [--json]`, `numan build [--target web-component]`, `numan test`, `numan break [--network chaos]`, `numan replay`, `numan explain [--html]`, `numan why`, `numan audit`, `numan fmt`, `numan fix`, `numan new`
  - `bin/volt-lsp.mjs` (stdio LSP server), `packages/vite-plugin-volt/`, `editors/vscode/`
  - Browser routes: `/` (Demos & Honest 3-Col Benchmark), `/playground`, `/tutorial` (Tour of NUMAN), `/widget` (`<volt-cart>` Shadow DOM Web Component)
- **Browser-Compatible Compiler:** `src/compiler.mjs` and `src/breaker.mjs` have zero Node.js dependencies.

---

## Honest Benchmarks

Run `npm test` to reproduce in Node, or open `http://localhost:4321` to measure in your browser.
We compare **3 columns**:
1. **NUMAN Wasm (batched)**
2. **Plain JS (same batching)** — apples-to-apples comparison
3. **Naive unbatched JS VDOM** — illustrative only

NUMAN is **not** magically faster than plain batched JS for simple integer loops or DOM writes (all DOM calls still cross into JS). Its value is **transactional safety, invariants, automatic rollback, Undo/Redo, and `numan break`**.

---

## Current Limitations

- **GC:** Two-semispace GC currently has a fixed 32 KB initial semispace threshold and does not yet run mid-loop inside a single huge event.
- **Experimental status (`v0.4.0`):** Ready for prototyping, demos, and tooling; external security audit for `widget` sandboxing is still pending before production claims.
- See [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md), [`docs/MIGRATION_FROM_REACT.md`](docs/MIGRATION_FROM_REACT.md), [`docs/SPEC.md`](docs/SPEC.md), [`SECURITY.md`](SECURITY.md), and [`CONTRIBUTING.md`](CONTRIBUTING.md).

---

## Quick Commands

```bash
npm test                                      # Full suite: 23 blocks (safety, GC, rollback, breaker, LSP, bench)
npm run fuzz                                  # 5,000 randomized programs validated with WebAssembly.validate()
npm run build                                 # Build counter.wasm, todo.wasm, cart.wasm, cart-widget.js + .d.ts
node bin/volt.mjs break examples/cart.volt    # Automatically find & shrink the cart bug
node bin/volt.mjs explain examples/todo.volt  # Print static reactivity & invariant graph
node bin/volt.mjs audit dist/cart.wasm        # Audit Wasm imports & capabilities
```

License: [MIT](LICENSE).
