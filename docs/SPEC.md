# NUMAN Language Specification (`v0.4.0`)

## 1. Execution Model: Atomic Events

All NUMAN code executes inside **event transactions**:

1. Before an event runs, the runtime snapshots user `state` globals and the active heap semispace.
2. DOM mutations emitted during the event are buffered (`domQueue`) and not applied immediately.
3. After state mutations complete, NUMAN checks all declared `invariant` expressions.
4. On any panic (out-of-bounds access, integer division/modulo by zero, invariant violation, memory budget exceeded, or blocked unsafe DOM element/attribute), the runtime discards `domQueue` and restores the pre-event snapshot byte-for-byte.
5. On success, buffered DOM updates are flushed, an optional undo snapshot is recorded (`history limit N`), and the two-semispace copying GC compacts live roots when heap usage crosses threshold.

## 2. Types

| Type | Wasm Representation | Notes |
|---|---|---|
| `i32` | `i32` | 32-bit signed integer; `/` and `%` check for zero |
| `f64` | `f64` | IEEE-754 double (`abs_f64`, `sqrt_f64`) |
| `bool` | `i32` (`0` / `1`) | Logical operators `&&`, `||`, `!` |
| `str` | `i32` pointer | Length-prefixed UTF-8 `[len: i32, bytes...]`; supports `{expr}` interpolation |
| `List<T>` | `i32` pointer | Header `[len: i32, cap: i32, dataPtr: i32]`; bounds-checked |
| `Map<K, V>` | `i32` pointer | Key/value lists; `.set()`, `.get() -> Option<V>`, `.has()`, `.len()`, `.clear()` |
| `Option<T>` | `i32` pointer | Tagged `Some(v)` / `None`; exhaustive `match` |
| `Result<T, E>` | `i32` pointer | Tagged `Ok(v)` / `Err(e)`; exhaustive `match` |
| `struct` | `i32` pointer | Aligned field layout in linear memory |
| `enum` | `i32` tag | `0, 1, 2, ...`; exhaustive `match` enforced at compile time |

## 3. Built-in Concurrency, Network & Timers

- `worker fn name(...) -> T`: compiler-enforced pure functions (no `state` access `[V0390]`), executed in a Web Worker via `spawn fn(arg) then callback`.
- `fetch_text(url, callback)`: asynchronous fetch delivering `Result<str, str>` into `callback` as an atomic transaction.
- `after(ms, callback)` / `every(ms, callback)`: timers delivering callbacks as atomic transactions.

## 4. Safety, Budgets & Persistence

- `invariant "msg" expr`: checked after every mutating event; triggers rollback on failure.
- `budget { wasm_size: N KB, memory: M KB }`: compile-time binary size check (`[V0501]`) and runtime heap limit check (`volt_panic(4)`).
- `persist stateName as "key" version N`: `localStorage` persistence with `volt.schema.lock` schema verification (`[V0401]`).
- `style { ... }`: component/Shadow-DOM scoped CSS.
- `extern fn name(...) -> T`: typed JS interop imports.
- `agent action fn(...) "desc"`: agent-ready action metadata.
