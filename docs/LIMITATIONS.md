# Limitations and What NUMAN Is NOT

NUMAN (`v0.4.0`) is an experimental transactional UI language compiled to WebAssembly. To keep expectations honest:

## What NUMAN Is NOT

- **Not a drop-in replacement for React, Svelte, or Solid in large content websites.** Those ecosystems have years of libraries, SSR frameworks, and browser DevTools.
- **Not magically faster than plain JS for raw DOM calls.** Every DOM mutation from Wasm still crosses into JS; NUMAN matches plain batched JS for simple loops and wins on transactional safety, invariants, Undo/Redo, and pure `worker fn` compute.
- **Not production-hardened for untrusted third-party scripts.** If a third party serves its own `.js` file, no `.wasm` audit can restrict it. Third-party widgets must only deliver `.wasm` loaded by a host-controlled bridge.

## Current Technical Limitations (`v0.4.0`)

1. **GC Semispace Threshold:** The two-semispace copying GC runs between events (starting at 16 KB used, 32 KB initial semispace) and does not run mid-loop inside a single huge event.
2. **No `async`/`await` syntax yet:** Asynchronous network calls use `fetch_text(url, callback)` with `Result<str, str>`.
3. **No closures/lambdas yet:** Collection filtering uses `for` loops and functions rather than inline lambdas.
4. **No multiplayer sync (`shared state`) yet:** Listed in `docs/HOJA_DE_RUTA.md` as a future phase once core traction is proven.
5. **External Security Review Pending:** The bridge security policy (`assertSafeTag`/`assertSafeAttr`) is tested internally, not yet externally audited.
