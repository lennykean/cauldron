//! Mounts a volume, or the files of a container, so that Linux programs can use them. This is only
//! for tests: Linux's kernel takes the place of ours.

#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
fn main() {
    linux::main();
}

#[cfg(not(target_os = "linux"))]
fn main() {
    panic!("this only works on Linux");
}
