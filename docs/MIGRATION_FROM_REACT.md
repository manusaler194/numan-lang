# NUMAN for React & Svelte Developers

## 1. State & Reactivity

In **React**, state lives inside `useState`, and every update re-runs the component function to diff a Virtual DOM.
In **NUMAN**, state is declared with `state` and dependencies are resolved at compile time:

```volt
state count: i32 = 0

fn inc() {
    count = count + 1
}

view {
    button(on_click=inc) { "Count: {count}" }
}
```

## 2. Errors & Rollback

In **React**, Error Boundaries catch render errors, **not** half-mutated state inside event handlers.
In **NUMAN**, every event is an atomic transaction: if an `invariant` fails, an index is out of bounds, or division by zero occurs, **all state and DOM changes are rolled back**.

## 3. Undo / Redo

Instead of installing a state-management library and writing inverse actions:

```volt
history limit 100
```

## 4. Lists

In **React**, use `.map()` with `key={item.id}`.
In **NUMAN**, use `for item in list key item.id { ... }` for keyed DOM row reuse.

## 5. Finding Bugs Without Writing Tests

```bash
numan break examples/cart.volt
```

NUMAN runs randomized event sequences against your compiled `.wasm` and shrinks any invariant violation to a minimal `.voltreplay` reproducer.
