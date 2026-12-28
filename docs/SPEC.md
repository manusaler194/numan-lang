# NUMAN Language Specification (`v0.4.0`)

## 1. Execution Model: Atomic Events

All NUMAN code executes inside **event transactions**:

1. Before an event runs, the runtime snapshots user `state` globals and the active heap region.
2. DOM mutations emitted during the event are buffered (`domQueue` / binary command buffer) and not applied immediately.
3. After state mutations complete, NUMAN checks all declared `invariant` expressions.
4. On any panic (out-of-bounds access, integer division/modulo by zero, invariant violation, memory budget exceeded, or blocked unsafe DOM element/attribute/style), the runtime discards buffered DOM updates and restores the pre-event snapshot byte-for-byte.
5. On success, buffered DOM updates are flushed, an optional undo snapshot is recorded (`history limit N`), and the dynamic disjoint copying GC compacts live roots when heap usage crosses `semiSize / 2` (doubling `semiSize` automatically when live data grows).

## 2. Types

| Type | Wasm Representation | Notes |
|---|---|---|
| `i32` | `i32` | 32-bit signed integer; `/` and `%` check for zero |
| `f64` | `f64` | IEEE-754 double (`abs_f64`, `sqrt_f64`) |
| `bool` | `i32` (`0` / `1`) | Logical operators `&&`, `||`, `!` |
| `str` | `i32` pointer | Length-prefixed UTF-8 `[len: i32, bytes...]`; supports `{expr}` interpolation |
| `List<T>` | `i32` pointer | Header `[len: i32, cap: i32, dataPtr: i32]`; bounds-checked; supports `.map`, `.filter`, `.any`, `.all`, `.count`, `.find` with lambdas |
| `Map<K, V>` | `i32` pointer | Open-addressing hash table `[count, cap, keysPtr, valsPtr, statesPtr]` (FNV-1a for `str`, Knuth mix for `i32`, 0.7 load-factor rehash); tree-shaken when unused; `.set()`, `.get() -> Option<V>`, `.has()`, `.len()`, `.clear()` |
| `Option<T>` | `i32` pointer | Tagged `Some(v)` / `None`; exhaustive `match` |
| `Result<T, E>` | `i32` pointer | Tagged `Ok(v)` / `Err(e)`; exhaustive `match` |
| `struct` | `i32` pointer | Aligned field layout in linear memory |
| `enum` | `i32` tag | `0, 1, 2, ...`; exhaustive `match` enforced at compile time |

## 3. Built-in Concurrency, Network, Async & Timers

- `worker fn name(...) -> T`: compiler-enforced pure functions (no `state` access `[N0390]`), executed in a Web Worker via `spawn fn(arg) then callback`.
- `async fn name(...)`: lowers `await fetch_text(url)` (sequential, inside `if`/`else`, or inside `while` loops) into independent atomic transaction phases via continuation-passing, persisting locals across `await` boundaries.
- `fetch_text(url, callback)`: asynchronous fetch delivering `Result<str, str>` into `callback` as an atomic transaction.
- `after(ms, callback)` / `every(ms, callback)`: timers delivering callbacks as atomic transactions.

## 4. Components & Lambdas

- **Bounded Recursive Components:** Components may invoke themselves recursively when guarded by `if`, up to `max_depth` (default `8`). Unguarded recursion is rejected with `[N0380]`.
- **First-Class Functions & Lambdas:** `fn(T1, T2) -> R` function types, function references, and `(x) => expr` / `(a, b) => expr` lambdas compile to Wasm `call_indirect` table calls; `List<T>` methods (`.map`, `.filter`, `.any`, `.all`, `.count`, `.find`) compile to zero-overhead inline loops with outer local capture.
- **Intra-Event GC Safepoints:** Loops (`while`, `for`) include typed shadow-root GC safepoints so long-running single-event loops stay flat in memory.

## 5. Safety, Budgets & Persistence

- `invariant "msg" expr`: checked after every mutating event; triggers rollback on failure.
- `budget { wasm_size: N KB, memory: M KB }`: compile-time binary size check (`[N0501]`) and runtime heap limit check (`numan_panic(4)`).
- `persist stateName as "key" version N`: `localStorage` persistence with `numan.schema.lock` schema verification (`[N0401]`).
- `style { ... }`: component/Shadow-DOM scoped CSS (hardened against `@import`, `expression(`, `behavior:`, and obfuscated `javascript:`/`vbscript:` URLs).
- `extern fn name(...) -> T`: typed JS interop imports.
- `agent action fn(...) "desc"`: agent-ready action metadata.
