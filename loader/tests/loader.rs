//! Checks the written modules. `run` lets the loader validate its result, so a
//! test that only calls `run` already proves that the output is valid wasm.
//! Whether it also does the right thing is tested in the browser.

use cauldron_loader::{Options, load};
use wasmparser::{KnownCustom, Operator, Parser, Payload, TypeRef};

fn try_run(wat: &str, options: &str) -> Result<(Vec<u8>, String), String> {
    let wasm = wat::parse_str(wat).expect("the test's own text is valid");
    let options = Options::parse(&format!("{options},validate=on")).unwrap();
    load(&wasm, &options).map(|output| (output.wasm, output.report))
}

fn run(wat: &str, options: &str) -> (Vec<u8>, String) {
    try_run(wat, options).unwrap_or_else(|e| panic!("{options}\n{wat}\n{e}"))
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

const EVERY_WAY: [&str; 9] = [
    "",
    "entry=all",
    "entry=nonleaf,grow=on",
    "read=word",
    "names=index,read=plain,hints=off",
    "save=anywhere",
    "save=anywhere,entry=all",
    "save=fork",
    "save=calls,names=strip,saver=asyncify",
];

/// Programs with everything that a compiler might write
const PROGRAMS: [&str; 14] = [
    // 0: Values on the stack around and inside loops
    r#"(module (memory 1) (func $f (param i32) (result i32)
         i32.const 7 local.get 0
         loop (param i32) (result i32)
           i32.const 1 i32.sub local.tee 0 local.get 0 br_if 0
         end i32.add))"#,
    // 1: Calls with values below them, of all types and in all kinds of blocks
    r#"(module (memory 1) (func $r (param i32) (result i64) (i64.extend_i32_u (call $r2 (local.get 0))))
         (func $r2 (param i32) (result i32) (i32.wrap_i64 (call $r (local.get 0))))
         (func (param i32 f64) (result f32) (local i64)
           f32.const 1 local.get 1 local.get 0 call $r i64.const 3
           block (param f64 i64 i64) (result f32)
             i64.add local.set 2 drop f64.const 2 drop f32.const 4
             local.get 0 call $r drop
           end f32.add))"#,
    // 2
    r#"(module (memory 1) (func $r (param i32) (result i32) (call $r (local.get 0)))
         (func (param i32) (result i32) (local v128 i64)
           i32.const 1 local.get 0 local.get 0
           if (param i32) (result i32) call $r else i32.const 2 i32.mul end
           v128.const i64x2 1 2 i32.const 5 call $r drop local.set 1
           (block (result i32) (i32.const 3) (br_if 0 (local.get 0)) (call $r))
           i32.add i32.add))"#,
    // 3: A jump table with values, to blocks at different heights
    r#"(module (memory 1) (func $r (result i32) (call $r))
         (func (param i32) (result i32)
           i32.const 10
           block (result i32)
             i32.const 20
             block (result i32)
               i32.const 30
               block (result i32)
                 call $r local.get 0 br_table 0 1 2 0
               end call $r i32.add i32.add
             end i32.add
           end i32.add))"#,
    // 4: Loops with parameters, results and calls
    r#"(module (memory 1) (func $r (param i32 i32) (result i32 i32) (call $r (local.get 1) (local.get 0)))
         (func (param i32) (result i32) i32.const 100 i32.const 3 local.get 0
           loop (param i32 i32) (result i32)
             call $r local.tee 0 local.get 0 br_if 0 i32.add
           end i32.sub))"#,
    // 5: The newer exceptions, with every kind of clause
    r#"(module (memory 1) (tag $t (param i32 i64)) (tag $u)
         (func $f (param i32) (result i32) (local exnref i64)
           (block $all (result exnref)
             (block $one (result i32 i64)
               (block $ref (result i32 i64 exnref)
                 (try_table (result i32) (catch $t $one) (catch_ref $t $ref) (catch_all_ref $all)
                   (loop $l (drop (call $f (local.get 0))) (br_if $l (local.get 0)))
                   (throw $t (i32.const 1) (i64.const 2)))
                 (return))
               (local.set 1) (drop) (drop) (drop (call $f (i32.const 0))) (throw_ref (local.get 1)))
             (local.set 2) (drop) (drop (call $f (i32.const 1))) (return (i32.const 0)))
           (drop (call $f (i32.const 2))) (throw_ref)))"#,
    // 6 and 7: The older ones
    "(module (memory 1) (tag $t) (func $f try loop call $f end catch $t call $f rethrow 0 end))",
    r#"(module (memory 1) (tag $t (param i32)) (tag $u)
         (func $f (param i32) (result i32) i32.const 5
           try (result i32)
             try (result i32) local.get 0 call $f delegate 0
             try call $g delegate 1
           catch $t call $f
           catch $u i32.const 1 call $f drop rethrow 0
           catch_all i32.const 2 call $f
           end i32.add)
         (func $g try call $g catch_all end try throw $u end))"#,
    // 8: Tail calls, also to the kernel and through a table
    r#"(module (type $f (func (result i32))) (import "wosix_1" "fork" (func $fork (type $f))) (memory 1)
         (table 3 funcref) (elem (i32.const 0) $a $b $fork)
         (func $a (type $f) (return_call $b)) (func $b (type $f) (return_call $fork))
         (func $c (type $f) (return_call_indirect (type $f) (i32.const 2)))
         (func $d (type $f) (i32.add (call $c) (call_indirect (type $f) (i32.const 1)))))"#,
    // 9: Pointers to functions as values
    r#"(module (type $f (func (result i32))) (import "wosix_1" "fork" (func $fork (type $f))) (memory 1)
         (global $g (ref $f) (ref.func $fork)) (elem declare func $x)
         (func $x (type $f) (call_ref $f (global.get $g)))
         (func (export "y") (result i32) (call_ref $f (ref.func $x))))"#,
    // 10 and 11: No memory, 64-bit memory
    "(module (func (loop (br 0))))",
    "(module (memory i64 1) (func (loop (drop (memory.grow (i64.const 1))) (br 0))))",
    // 12: Garbage collection
    r#"(module (memory 1) (type $s (struct (field (mut i32)))) (global $r (mut (ref null $s)) (ref.null $s))
         (func $a (param i32) (local (ref null $s)) (local.set 1 (struct.new $s (local.get 0)))
           (call $a (local.get 0)) (global.set $r (local.get 1))))"#,
    // 13: An imported memory, a start function, passive segments, a handler
    r#"(module (import "wasi" "memory" (memory 1 4 shared)) (import "env" "g" (global $g (mut i64)))
         (import "wosix_1" "read" (func $read (param i32 i32 i32) (result i32)))
         (global $sp (mut i32) (i32.const 1024)) (global $f (mut f32) (f32.const 1))
         (func $start (memory.init $d (i32.const 16) (i32.const 0) (i32.const 3)) (data.drop $d))
         (start $start) (data $d "abc") (table 1 funcref) (elem (i32.const 0) func $handler)
         (func $handler (param i32) (drop (call $read (local.get 0) (i32.const 1) (i32.const 2))))
         (func (export "x") (global.set $g (i64.const 1)) (call_indirect (param i32) (i32.const 0) (i32.const 0))))"#,
];

#[test]
fn every_program_stays_valid() {
    for program in PROGRAMS {
        for options in EVERY_WAY {
            run(program, options);
        }
    }
}

#[test]
fn only_impossible_programs_go_without_stack_saving() {
    let refused = |program: &&str| !run(program, "save=anywhere").1.contains("\"refused\":null");
    // No memory, 64-bit memory, and a reference that is needed after a call
    let list: Vec<usize> = (0..PROGRAMS.len()).filter(|&i| refused(&PROGRAMS[i])).collect();
    assert_eq!(list, [10, 11, 12]);
}

#[test]
fn refuses_invalid_modules_multi_memory_and_reserved_names() {
    let refused = |wasm: &[u8]| match load(wasm, &Options::default()) {
        Ok(_) => panic!("this program must be refused"),
        Err(message) => message,
    };
    // Truncated / garbage bytes
    assert!(refused(b"not wasm").contains("not valid"));

    // Memory 1 does not exist in this program, but it would after our changes (flags memory).
    let text = "(module (memory 1) (memory 1) (func (i32.store 1 (i32.const 0) (i32.const 7))))";
    let mut wasm = wat::parse_str(text).unwrap();
    let section = wasm.windows(6).position(|w| w == [5, 5, 2, 0, 1, 0]).unwrap();
    wasm.splice(section..section + 7, [5, 3, 1, 0, 1]);
    assert!(refused(&wasm).contains("not valid"));

    // Multiple memories are refused so a program cannot collide with the flags memory.
    let multi = wat::parse_str("(module (memory 1) (memory 1))").unwrap();
    assert!(refused(&multi).contains("more than one memory"));

    // Reserved cauldron imports and exports
    for text in [
        r#"(module (import "cauldron" "flags" (memory 1 1 shared)))"#,
        r#"(module (import "cauldron" "checkin" (func)))"#,
        r#"(module (import "cauldron" "save" (tag)))"#,
        r#"(module (func (export "cauldron.continue")))"#,
        r#"(module (memory (export "cauldron.stack_memory") 1))"#,
    ] {
        assert!(refused(&wat::parse_str(text).unwrap()).contains("reserved"), "{text}");
    }

    // A spoofed "cauldron" custom section is dropped and replaced with ours.
    let (wasm, _) = run(r#"(module (memory 1) (@custom "cauldron" "{}"))"#, "");
    let ours = Parser::new(0).parse_all(&wasm).filter(|payload| {
        matches!(payload, Ok(Payload::CustomSection(s)) if s.name() == "cauldron")
    });
    assert_eq!(ours.count(), 1);
}

#[test]
fn uses_wosix_names_and_redirects_memory_grow() {
    for wat in [
        "(module (memory 1) (func (result i32) (memory.grow (i32.const 3))))",
        r#"(module (import "other" "mem" (memory 1)) (func (result i32) (memory.grow (i32.const 3))))"#,
    ] {
        let (wasm, _) = run(wat, "entry=none,grow=on");
        let mut memory_imports = Vec::new();
        for payload in Parser::new(0).parse_all(&wasm) {
            if let Payload::ImportSection(s) = payload.unwrap() {
                for import in s.into_imports() {
                    let import = import.unwrap();
                    if matches!(import.ty, TypeRef::Memory(_)) {
                        memory_imports.push((import.module, import.name));
                    }
                }
            }
        }
        assert_eq!(memory_imports, [("env", "memory"), ("cauldron", "flags")]);
        let ops = &operators(&wasm)[0];
        assert!(!ops.iter().any(|(_, op)| matches!(op, Operator::MemoryGrow { .. })));
        assert!(ops.iter().any(|(_, op)| matches!(op, Operator::Call { function_index: 1 })));
    }
}

#[test]
fn every_branch_hint_points_to_a_branch() {
    let module = r#"(module (memory 1)
        (func $f (param i32) (loop $l (nop) (@metadata.code.branch_hint "\01") (br_if $l (local.get 0))))
        (func $g (param i32) (local i64) (call $f (local.get 0)) (loop (block (loop (br_if 1 (local.get 0)))))))"#;
    for options in ["", "save=anywhere", "save=anywhere,entry=all", "flag=program:0"] {
        let (wasm, _) = run(module, options);
        let functions = operators(&wasm);
        let mut hints_checked = 0;
        for payload in Parser::new(0).parse_all(&wasm) {
            let Payload::CustomSection(section) = payload.unwrap() else { continue };
            let KnownCustom::BranchHints(reader) = section.as_known() else { continue };
            for function in reader {
                let function = function.unwrap();
                let ops = &functions[function.func as usize - 1];
                for hint in function.hints {
                    let hint = hint.unwrap();
                    let (_, op) = ops
                        .iter()
                        .find(|(offset, _)| *offset == hint.func_offset as u64)
                        .expect("the hint points at the start of an instruction");
                    assert!(matches!(op, Operator::BrIf { .. } | Operator::If { .. }), "hint for {op:?}");
                    hints_checked += 1;
                }
            }
        }
        assert!(hints_checked >= 2);
    }
}
