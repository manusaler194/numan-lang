state count: i32 = 0
state step: i32 = 1

fn clamp_zero(val: i32) -> i32 {
    if val < 0 {
        return 0
    }
    return val
}

fn inc() {
    count = count + step
}

fn dec() {
    count = clamp_zero(count - step)
}

fn boost() {
    step = step + 1
}

fn reset() {
    count = 0
    step = 1
}

fn stress_100k() {
    let i: i32 = 0
    while i < 100000 {
        count = count + 1
        i = i + 1
    }
}

view {
    div(class="card") {
        h1 { "Volt Counter (Wasm)" }
        p {
            "Count: "
            span(class="val") { {count} }
        }
        p {
            "Double: "
            span(class="val") { {count * 2} }
        }
        p {
            "Step: "
            span(class="val") { {step} }
        }
        if count >= 5 && step >= 1 {
            p(class="val") { "Combo alto activado!" }
        }
        div(class="row") {
            button(on_click=inc) { "+" }
            button(on_click=dec) { "-" }
            button(on_click=boost) { "Step +1" }
            button(on_click=reset) { "Reset" }
        }
    }
}
