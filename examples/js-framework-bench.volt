// Standard js-framework-benchmark (keyed) candidate in Volt
struct Row { id: i32, label: str }

state rows: List<Row> = []
state next_id: i32 = 1
state selected: i32 = 0

fn create_1000() {
  rows = []
  let i: i32 = 0
  while i < 1000 {
    rows.push(Row { id: next_id, label: "Item #{next_id}" })
    next_id = next_id + 1
    i = i + 1
  }
}

fn append_1000() {
  let i: i32 = 0
  while i < 1000 {
    rows.push(Row { id: next_id, label: "Item #{next_id}" })
    next_id = next_id + 1
    i = i + 1
  }
}

fn update_every_10th() {
  let i: i32 = 0
  while i < rows.len() {
    rows[i].label = "{rows[i].label} !!!"
    i = i + 10
  }
}

fn select_row(id: i32) {
  selected = id
}

fn remove_row(idx: i32) {
  rows.remove(idx)
}

fn clear_rows() {
  rows = []
  selected = 0
}

view {
  div {
    h1 { "Volt Keyed Benchmark ({rows.len()} rows)" }
    button(on_click=create_1000) { "Create 1,000 rows" }
    button(on_click=append_1000) { "Append 1,000 rows" }
    button(on_click=update_every_10th) { "Update every 10th" }
    button(on_click=clear_rows) { "Clear" }
    table {
      tbody {
        for (r, idx) in rows key r.id {
          tr(class={if r.id == selected { "danger" } else { "" }}) {
            td { {r.id} }
            td { a(on_click=select_row(r.id)) { {r.label} } }
            td { button(on_click=remove_row(idx)) { "x" } }
          }
        }
      }
    }
  }
}
