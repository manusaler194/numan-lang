history limit 50

enum Filter {
    All,
    Active,
    Done
}

struct Todo {
    text: str,
    done: bool
}

state draft: str = "" no_history
state filter: Filter = Filter.All
state todos: List<Todo> = [
    Todo { text: "Probar Volt Wasm", done: true },
    Todo { text: "Probar Undo / Redo", done: false }
]

invariant "max 500 todos" todos.len() <= 500

component Badge(label: str, total: i32) {
    span(class="badge") {
        {label}
        ": "
        {total}
    }
}

fn set_draft(text: str) {
    draft = text
}

fn add_todo() {
    if str_len(draft) > 0 {
        todos.push(Todo { text: draft, done: false })
        draft = ""
    }
}

fn toggle_todo(idx: i32) {
    todos[idx].done = !todos[idx].done
}

fn remove_todo(idx: i32) {
    todos.remove(idx)
}

fn clear_all() {
    todos.clear()
}

fn show_all() {
    filter = Filter.All
}

fn show_active() {
    filter = Filter.Active
}

fn show_done() {
    filter = Filter.Done
}

fn is_visible(done: bool) -> bool {
    return match filter {
        Filter.All => true,
        Filter.Active => !done,
        Filter.Done => done
    }
}

fn remaining() -> i32 {
    let n: i32 = 0
    for t in todos {
        if !t.done {
            n = n + 1
        }
    }
    return n
}

view {
    div(class="card") {
        div(class="header") {
            h1 { "Volt Todo (v0.4)" }
            Badge(label="Pendientes", total={remaining()})
        }
        form(class="row", on_submit=add_todo) {
            input(type="text", placeholder="Nueva tarea...", value={draft}, on_input=set_draft)
            button(type="submit") { "Añadir" }
        }
        div(class="row") {
            button(class="secondary", on_click=show_all) { "Todas" }
            button(class="secondary", on_click=show_active) { "Activas" }
            button(class="secondary", on_click=show_done) { "Hechas" }
        }
        if todos.len() == 0 {
            p(class="empty") { "No hay tareas pendientes." }
        }
        ul(class="list") {
            for (item, idx) in todos {
                if is_visible(item.done) {
                    li(class="todo-item") {
                        label(class="todo-label") {
                            input(type="checkbox", checked={item.done}, on_change=toggle_todo(idx))
                            if item.done {
                                span(class="todo-done") { {item.text} }
                            }
                            if !item.done {
                                span { {item.text} }
                            }
                        }
                        button(class="del", on_click=remove_todo(idx)) { "×" }
                    }
                }
            }
        }
        div(class="row") {
            button(class="secondary", on_click=undo, disabled={!can_undo()}) { "Deshacer" }
            button(class="secondary", on_click=redo, disabled={!can_redo()}) { "Rehacer" }
            button(class="secondary", on_click=clear_all) { "Limpiar" }
        }
    }
}
