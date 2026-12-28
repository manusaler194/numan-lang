state samples: i32 = 1000000
state result: f64 = 0.0
state running: bool = false

worker fn compute_rms(n: i32) -> f64 {
    let i: i32 = 1
    let sum: f64 = 0.0
    while i <= n {
        let x: f64 = to_f64(i)
        sum = sum + (x * 0.001)
        i = i + 1
    }
    return sqrt_f64(abs_f64(sum))
}

fn start_analysis() {
    running = true
    spawn compute_rms(samples) then on_done
}

fn on_done(val: f64) {
    result = val
    running = false
}

test "compute_rms computes positive root" {
    let r: f64 = compute_rms(100)
    assert r > 2.0
}

view {
    div(class="card") {
        h1 { "Volt Worker Analytics" }
        p { "Samples: {samples}" }
        p { "RMS Result: {result}" }
        button(on_click=start_analysis, disabled={running}) {
            if running { "Computing..." }
            if !running { "Run 1M Worker Compute" }
        }
    }
}
