//! The tests of FEX-Emu. See `fex.ts`.

use x64_check::{fex, memory};

#[test]
fn assembly_tests_of_fex() {
    memory::reserve();
    let text = include_str!("../fex/tests.txt");
    let tests = fex::parse(text);
    assert!(tests.len() > 1200);
    let wrong = tests.iter().flat_map(|test| {
        test.run().into_iter().map(move |mistake| format!("{}: {mistake}", test.name))
    });
    let wrong: Vec<String> = wrong.collect();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
