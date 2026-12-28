# Limitations and What NUMAN Is NOT

NUMAN (`v0.4.0`) is an experimental transactional UI language compiled to WebAssembly. To keep expectations honest:

## What NUMAN Is NOT

- **Not a drop-in replacement for React, Svelte, or Solid in large content websites.** Those ecosystems have years of libraries, SSR frameworks, and browser DevTools.
- **Not magically faster than plain JS for raw DOM calls.** Every DOM mutation from Wasm still crosses into JS; NUMAN matches plain batched JS for simple loops and wins on transactional safety, invariants, Undo/Redo, and pure `worker fn` compute.
- **Not production-hardened for untrusted third-party scripts.** If a third party serves its own `.js` file, no `.wasm` audit can restrict it. Third-party widgets must only deliver `.wasm` loaded by a host-controlled bridge.

## Current Technical Limitations (`v0.4.0`)

1. **First-class lambdas without outer local capture:** Named functions and non-capturing lambdas (`fn(T) -> R`, `(x) => expr`) work as first-class values via Wasm `call_indirect`, while outer-local capturing lambdas are supported inside `List<T>` methods (`.map`, `.filter`, `.any`, `.all`, `.count`, `.find`).
2. **Async I/O primitive:** `async fn` / `await` supports sequential, `if`/`else`, and `while` control flow over `fetch_text(url)`, not arbitrary user-defined promises.
3. **No multiplayer sync (`shared state`) server yet:** Client-side rollback netcode hooks exist, while a production hosted sync backend remains future work.
4. **External Security Review Pending:** The hardened bridge security policy (`assertSafeTag`/`assertSafeAttr`/`inject_style`) is tested internally, not yet externally audited.
