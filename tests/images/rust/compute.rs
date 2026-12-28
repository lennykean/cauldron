//! The spectral norm, from the Computer Language Benchmarks Game, on two threads.
use std::thread;

const N: usize = 1000;

fn a(i: usize, j: usize) -> f64 {
    1.0 / ((i + j) * (i + j + 1) / 2 + i + 1) as f64
}

fn multiply(v: &[f64], element: impl Fn(usize, usize) -> f64 + Sync) -> Vec<f64> {
    let mut out = vec![0.0; N];
    let (left, right) = out.split_at_mut(N / 2);
    let fill = |out: &mut [f64], offset: usize| {
        for (i, slot) in out.iter_mut().enumerate() {
            *slot = v.iter().enumerate().map(|(j, x)| element(i + offset, j) * x).sum();
        }
    };
    thread::scope(|scope| {
        scope.spawn(|| fill(left, 0));
        fill(right, N / 2);
    });
    out
}

fn main() {
    let twice = |v: &[f64]| multiply(&multiply(v, a), |i, j| a(j, i));
    let mut u = vec![1.0; N];
    let mut v = vec![0.0; N];
    for _ in 0..10 {
        v = twice(&u);
        u = twice(&v);
    }
    let dot = |x: &[f64], y: &[f64]| x.iter().zip(y).map(|(x, y)| x * y).sum::<f64>();
    println!("{:.9}", (dot(&u, &v) / dot(&v, &v)).sqrt());
}
