history limit 50

budget {
  wasm_size: 16 KB
  memory: 512 KB
}

style {
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 1.5rem; max-width: 400px; color: #e2e8f0; }
  .header { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; }
  h1 { margin: 0 0 0.65rem 0; font-size: 1.25rem; color: #38bdf8; }
  .badge { background: #0ea5e922; border: 1px solid #38bdf866; color: #7dd3fc; padding: 0.2rem 0.6rem; border-radius: 999px; font-size: 0.82rem; font-weight: 600; }
  .muted { color: #94a3b8; font-size: 0.86rem; margin: 0.35rem 0; }
  .row { display: flex; gap: 0.5rem; margin-top: 0.9rem; flex-wrap: wrap; }
  button { background: #38bdf8; color: #0f172a; border: none; border-radius: 8px; padding: 0.45rem 0.85rem; font-weight: 700; cursor: pointer; }
  button:disabled { opacity: 0.4; cursor: not-allowed; }
  button.secondary { background: #334155; color: #e2e8f0; }
  button.del { background: #ef4444; color: #fff; padding: 0.2rem 0.55rem; }
  .list { list-style: none; padding: 0; margin: 0.85rem 0 0 0; display: flex; flex-direction: column; gap: 0.45rem; }
  .todo-item { display: flex; justify-content: space-between; align-items: center; background: #0f172a; padding: 0.5rem 0.7rem; border-radius: 8px; border: 1px solid #334155; }
}

state items: List<i32> = []
state coupon: i32 = 0
state total: i32 = 0

invariant "total >= 0" total >= 0

fn add_item(price: i32) {
    if price > 0 {
        items.push(price)
        total = total + price
    }
}

fn apply_coupon() {
    if coupon == 0 && total >= 8 {
        coupon = 8
        total = total - 8
    }
}

fn remove_item(idx: i32) {
    let p: i32 = items[idx]
    items.remove(idx)
    total = total - p
}

fn add_item_10() {
    add_item(10)
}

fn add_item_5() {
    add_item(5)
}

test "add_item updates total and count" {
    add_item(10)
    add_item(5)
    assert total == 15
    assert items.len() == 2
}

test "coupon subtracts 8 when total >= 8" {
    add_item(10)
    apply_coupon()
    assert total == 2
}

view {
    div(class="card") {
        div(class="header") {
            h1 { "Volt Cart (Invariant)" }
            span(class="badge") { "Total: $" {total} }
        }
        p(class="muted") {
            "Items: " {items.len()} " | Cupón: -$" {coupon}
        }
        p(class="muted") {
            "Prueba: Añadir $10 → Cupón -$8 → Quitar ítem 0. El invariante revierte el fallo."
        }
        div(class="row") {
            button(on_click=add_item_10) { "+ Item $10" }
            button(on_click=add_item_5) { "+ Item $5" }
            button(on_click=apply_coupon) { "Cupón -$8" }
        }
        ul(class="list") {
            for (price, idx) in items {
                li(class="todo-item") {
                    span { "Producto #" {idx} " — $" {price} }
                    button(class="del", on_click=remove_item(idx)) { "Quitar" }
                }
            }
        }
        div(class="row") {
            button(class="secondary", on_click=undo, disabled={!can_undo()}) { "Deshacer" }
            button(class="secondary", on_click=redo, disabled={!can_redo()}) { "Rehacer" }
        }
    }
}
