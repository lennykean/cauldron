//! Compares our CPU with what QEMU did. See `README.md` for the differences.
//!
//! This runs the first 1/16 of all recorded states. With `ALL=1`, it runs all of them.

use x64_check::class::CLASSES;
use x64_check::memory;
use x64_check::record::Record;

#[test]
fn records() {
    memory::reserve();
    let is_short = std::env::var("ALL").is_err();
    let mut wrong = Vec::new();
    for class in CLASSES {
        let path = format!("{}/records/{}", env!("CARGO_MANIFEST_DIR"), class.name);
        let bytes = std::fs::read(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
        let record = Record::from_bytes(&bytes);
        assert!(record.entries.len() >= class.cases, "{} has too few instructions", class.name);
        for number in record.check(class, is_short) {
            wrong.push(format!("{} {number}: {:02x?}", class.name, record.entries[number].code));
        }
    }
    assert!(
        wrong.is_empty(),
        "For details, run record.sh explain CLASS NUMBER.\n{}",
        wrong.join("\n")
    );
}
