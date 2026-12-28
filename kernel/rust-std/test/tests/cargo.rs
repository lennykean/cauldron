//! Shows that `cargo test` works. Each test runs in a process of its own.
use std::process::Command;

#[test]
fn starts_programs() {
    let output = Command::new(env!("CARGO_BIN_EXE_start")).output();
    // Only the test itself is in the container.
    assert_eq!(output.unwrap_err().kind(), std::io::ErrorKind::NotFound);
}

#[test]
#[should_panic(expected = "a panic ends the program")]
fn panics() {
    panic!("a panic ends the program, but not the other tests");
}
