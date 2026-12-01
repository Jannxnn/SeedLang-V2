// 诚实版基准的 Rust 参考实现：规模由 BENCH_N 在运行期给出。
use std::env;

fn envn(dflt: i64) -> i64 {
    match env::var("BENCH_N") {
        Ok(v) => {
            let n: i64 = v.parse().unwrap_or(0);
            if n > 0 { n } else { dflt }
        }
        Err(_) => dflt,
    }
}

// 单进程内重复次数（默认 1）：与 C 版一致，用于摊薄进程启动抖动。
fn envreps() -> i64 {
    match env::var("BENCH_REPS") {
        Ok(v) => {
            let n: i64 = v.parse().unwrap_or(0);
            if n > 0 { n } else { 1 }
        }
        Err(_) => 1,
    }
}

fn fib(n: i64) -> i64 {
    if n <= 1 { return n; }
    fib(n - 1) + fib(n - 2)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        eprintln!("Usage: bench <test>");
        std::process::exit(1);
    }
    let test = args[1].as_str();

    if test == "fib" {
        let n = envn(42);
        let mut acc: i64 = 0;
        // black_box 必不可少：LLVM 能看出 fib 是纯函数，会把循环里的重复调用
        // 折叠成一次再乘 reps（实测耗时与 reps=1 完全相同，等于没干活）。
        for _ in 0..envreps() {
            acc += std::hint::black_box(fib(std::hint::black_box(n)));
        }
        println!("{}", acc);
    } else if test == "loop" {
        let n = envn(100_000_000);
        let mut total: i64 = 0;
        for i in 0..n { total ^= i + 1; }
        println!("{}", total);
    } else if test == "array" {
        let n = envn(1_000_000);
        let mut arr: Vec<i64> = Vec::with_capacity(n as usize);
        for i in 0..n { arr.push(i); }
        println!("{}", arr.len());
    } else if test == "nested" {
        let n = envn(500);
        let mut total: i64 = 0;
        for i in 0..n { for j in 0..n { total ^= i * j; } }
        println!("{}", total);
    } else if test == "string" {
        let n = envn(100_000);
        let mut s = String::with_capacity(n as usize + 1);
        for _ in 0..n { s.push('a'); }
        println!("{}", s.len());
    } else if test == "math" {
        let n = envn(1_000_000);
        let mut total: f64 = 0.0;
        for i in 0..n { total += (((i + 1) as f64)).sqrt(); }
        println!("{:.0}", total);
    }
}
