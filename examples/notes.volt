history limit 100

struct Note {
    id: i32,
    text: str
}

state draft: str = "" no_history
state next_id: i32 = 2
state notes: List<Note> = [
    Note { id: 1, text: "Welcome to Volt Notes" }
]
state saved_count: i32 = 1
persist saved_count as "notes_count" version 1

invariant "notes bounded" notes.len() <= 200

fn set_draft(v: str) {
    draft = v
}

fn add_note() {
    if str_len(draft) > 0 {
        notes.push(Note { id: next_id, text: draft })
        next_id = next_id + 1
        saved_count = notes.len()
        draft = ""
    }
}

fn delete_note(idx: i32) {
    notes.remove(idx)
    saved_count = notes.len()
}

test "add_note appends and clears draft" {
    set_draft("Test note")
    add_note()
    assert notes.len() == 2
    assert str_len(draft) == 0
}

view {
    div(class="card") {
        h1 { "Volt Notes ({notes.len()})" }
        form(on_submit=add_note) {
            input(type="text", placeholder="Write a note...", value={draft}, on_input=set_draft)
            button(type="submit") { "Save" }
        }
        ul {
            for (n, idx) in notes key n.id {
                li {
                    span { {n.text} }
                    button(on_click=delete_note(idx)) { "Delete" }
                }
            }
        }
        div {
            button(on_click=undo, disabled={!can_undo()}) { "Undo" }
            button(on_click=redo, disabled={!can_redo()}) { "Redo" }
        }
    }
}
