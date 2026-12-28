//! Checks the written modules. `run` lets the tool validate its result, so a test
//! that only calls `run` already proves that the output is valid wasm.

use cauldron_checkin::{Options, instrument};
use wasmparser::{KnownCustom, Operator, Parser, Payload};

fn run(wat: &str, options: &str) -> (Vec<u8>, String) {
    let wasm = wat::parse_str(wat).expect("the test's own text is valid");
    let options = Options::parse(&format!("{options},validate=on")).unwrap();
    let output = instrument(&wasm, &options).expect("instrument");
    (output.wasm, output.report)
}

fn operators(wasm: &[u8]) -> Vec<Vec<(u64, Operator<'_>)>> {
    let mut functions = Vec::new();
    for payload in Parser::new(0).parse_all(wasm) {
        if let Payload::CodeSectionEntry(body) = payload.unwrap() {
            let start = body.range().start;
            let mut reader = body.get_operators_reader().unwrap();
            let mut ops = Vec::new();
            while !reader.eof() {
                let (op, offset) = reader.read_with_offset().unwrap();
                ops.push((offset - start, op));
            }
            functions.push(ops);
        }
    }
    functions
}

const EVERY_PLACEMENT: [&str; 7] = [
    "",
    "entry=cycles",
    "entry=nonleaf,stride=64",
    "entry=cycles,stride=8,outline=on",
    "flag=kernel",
    "flag=private,read=plain,hints=off",
    "names=index,read=word",
];

#[test]
fn modules_with_unusual_features_stay_valid() {
    let modules = [
        // Values on the stack around and inside loops
        r#"(module (memory 1) (func (param i32) (result i32)
             i32.const 7 local.get 0
             loop (param i32) (result i32)
               i32.const 1 i32.sub local.tee 0 local.get 0 br_if 0
             end i32.add))"#,
        // Both kinds of exceptions
        r#"(module (memory 1) (tag $t (param i32)) (func $f (param i32)
             (block $h (result i32)
               (try_table (catch $t $h) (loop $l (throw $t (local.get 0)) (br $l))) (return))
             drop))"#,
        "(module (memory 1) (tag $t) (func try loop call 0 end catch $t rethrow 0 end))",
        // Tail calls, vectors, typed references, garbage collection
        r#"(module (memory 1) (type $s (struct (field (mut i32)))) (type $f (func (param i32)))
             (global $r (mut (ref null $s)) (ref.null $s)) (global $v (mut v128) (v128.const i64x2 1 2))
             (func $a (param i32) (return_call $b (local.get 0)))
             (func $b (type $f) (loop (global.set $v (i8x16.add (global.get $v) (global.get $v)))
               (global.set $r (struct.new $s (local.get 0))) (br_if 0 (local.get 0)))
               (return_call_ref $f (local.get 0) (ref.func $b)))
             (elem declare func $b))"#,
        // No memory at all, several memories, 64-bit memory
        "(module (func (loop (br 0))))",
        r#"(module (memory $a 1) (memory $b 2 3) (func (loop
             (i32.store $b (i32.const 0) (i32.load $a (i32.const 8))) (br 0))))"#,
        "(module (memory i64 1) (func (loop (drop (memory.grow (i64.const 1))) (br 0))))",
        // An imported memory, a start function, passive segments, a table
        r#"(module (import "env" "memory" (memory 1 4 shared)) (import "env" "g" (global $g (mut i64)))
             (func $start (memory.init $d (i32.const 16) (i32.const 0) (i32.const 3)) (data.drop $d))
             (start $start) (data $d "abc") (table 1 funcref) (elem (i32.const 0) func $start)
             (func (export "x") (global.set $g (i64.const 1)) (call_indirect (i32.const 0))))"#,
    ];
    for module in modules {
        for options in EVERY_PLACEMENT {
            run(module, options);
        }
    }
}

#[test]
fn every_hint_belongs_to_a_branch() {
    let module = r#"(module (memory 1)
        (func $f (param i32) (loop $l (nop) (@metadata.code.branch_hint "\01") (br_if $l (local.get 0))))
        (func $g (param i32) (local i64) (call $f (local.get 0)) (loop (block (loop (br_if 1 (local.get 0)))))))"#;
    for options in EVERY_PLACEMENT.iter().filter(|o| !o.contains("hints=off")) {
        let (wasm, _) = run(module, options);
        let functions = operators(&wasm);
        let (mut likely, mut unlikely) = (0, 0);
        for payload in Parser::new(0).parse_all(&wasm) {
            let Payload::CustomSection(section) = payload.unwrap() else { continue };
            let KnownCustom::BranchHints(reader) = section.as_known() else { continue };
            for function in reader {
                let function = function.unwrap();
                // One function is imported: the check-in.
                let ops = &functions[function.func as usize - 1];
                for hint in function.hints {
                    let hint = hint.unwrap();
                    let (_, op) = ops
                        .iter()
                        .find(|(offset, _)| *offset == hint.func_offset as u64)
                        .expect("the hint points at the start of an instruction");
                    match op {
                        Operator::BrIf { .. } if hint.taken => likely += 1,
                        Operator::If { .. } if !hint.taken => unlikely += 1,
                        op => panic!("hint for {op:?}"),
                    }
                }
            }
        }
        assert_eq!(likely, 1, "the program's own hint is kept");
        assert!(unlikely >= 1);
    }
}

#[test]
fn the_flag_goes_to_address_0_when_possible() {
    let place = |wat: &str| {
        let (_, report) = run(wat, "");
        let (_, rest) = report.split_once("\"flag\":\"").unwrap();
        rest.split_once('"').unwrap().0.to_string()
    };
    assert_eq!(place(r#"(module (memory 1) (data (i32.const 1024) "x"))"#), "program:0");
    assert_eq!(place(r#"(module (memory 1) (data (i32.const 2) "x"))"#), "kernel");
    assert_eq!(place("(module (memory 0))"), "kernel");
    assert_eq!(place("(module (memory i64 1))"), "kernel");
    assert_eq!(place("(module)"), "kernel");
}

#[test]
fn programs_cannot_reach_the_kernels_memory() {
    let refused = |wasm: &[u8]| match instrument(wasm, &Options::default()) {
        Ok(_) => panic!("this program must be refused"),
        Err(message) => message,
    };
    // Memory 1 does not exist in this program, but it would after our changes.
    let text = "(module (memory 1) (memory 1) (func (i32.store 1 (i32.const 0) (i32.const 7))))";
    let mut wasm = wat::parse_str(text).unwrap();
    let section = wasm.windows(6).position(|w| w == [5, 5, 2, 0, 1, 0]).unwrap();
    wasm.splice(section..section + 7, [5, 3, 1, 0, 1]);
    assert!(refused(&wasm).contains("not valid"), "{}", refused(&wasm));
    for text in [
        r#"(module (import "cauldron" "kernel_memory" (memory 1 65536 shared)))"#,
        r#"(module (import "asyncify" "start_unwind" (func (param i32))))"#,
        r#"(module (memory (export "cauldron.kernel_memory") 1))"#,
        r#"(module (func (export "asyncify_get_state")))"#,
    ] {
        assert!(refused(&wat::parse_str(text).unwrap()).contains("reserved"));
    }
    // A program cannot describe itself in our place.
    let (wasm, _) = run(r#"(module (memory 1) (@custom "cauldron" "{}"))"#, "");
    let ours = Parser::new(0).parse_all(&wasm).filter(|payload| {
        matches!(payload, Ok(Payload::CustomSection(s)) if s.name() == "cauldron")
    });
    assert_eq!(ours.count(), 1);
}

#[test]
fn growing_memory_goes_to_the_kernel() {
    let wat = "(module (memory 1) (func (result i32) (memory.grow (i32.const 3))))";
    let count = |options| {
        let (wasm, _) = run(wat, options);
        let functions = operators(&wasm);
        let has = |f: fn(&Operator) -> bool| functions[0].iter().filter(|(_, op)| f(op)).count();
        (
            has(|op| matches!(op, Operator::MemoryGrow { .. })),
            has(|op| matches!(op, Operator::Call { function_index: 1 })),
        )
    };
    assert_eq!(count("entry=none"), (1, 0));
    assert_eq!(count("entry=none,grow=on"), (0, 1));
}

#[test]
fn the_exceptions_experiment_writes_valid_modules() {
    let wat = r#"(module (import "wosix_1" "fork" (func $fork (result i32))) (memory 1)
        (table 1 funcref) (elem (i32.const 0) $indirect) (global $g (mut i32) (i32.const 0))
        (func $indirect (param i64 f32) (drop (call $fork)))
        (func $caller (param i32) (result f64) (local v128 f64)
          (loop (call_indirect (param i64 f32) (i64.const 1) (f32.const 2) (i32.const 0))
            (br_if 1 (f64.const 3) (local.get 0)) (drop) (br_if 0 (local.get 0)))
          (return (local.get 2)))
        (func $unrelated (loop (br_if 0 (global.get $g)))))"#;
    for options in ["", "flag=kernel", "stride=64"] {
        let (wasm, report) =
            run(wat, &format!("{options},idea-exceptions=on,reach=wosix_1.fork;cauldron.checkin"));
        assert!(report.contains("\"onSavedStack\":[2, 3, 4]"), "{report}");
        let wrapped = operators(&wasm)
            .iter()
            .filter(|ops| ops.iter().any(|(_, op)| matches!(op, Operator::TryTable { .. })))
            .count();
        assert_eq!(wrapped, 3);
    }
}

#[test]
fn small_loops_count_down() {
    let wat = "(module (memory 1) (func (loop (br 0)) (loop (call 0) (br 0))))";
    let (_, report) = run(wat, "entry=none,stride=64");
    assert!(report.contains("\"loop\":2,\"strided\":1"), "{report}");
}
