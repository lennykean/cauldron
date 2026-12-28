//! Compression, and data that is damaged or malicious.

mod common;
use common::*;
use ruzstd::encoding::{CompressionLevel, compress_to_vec};
use wci_images::*;

fn example() -> Vec<u8> {
    let text: String = (0..60_000).map(|n| format!("line {n}\n")).collect();
    Tar::new().file("a", &text).file("b", "end").finish()
}

fn check(fs: &ImageFs<<Memory as Storage>::Store>) {
    assert_eq!(paths(fs), "/a /b");
    assert_eq!(text(fs, "b"), "end");
    assert!(text(fs, "a").ends_with("line 59999\n"));
}

fn zstd(data: &[u8]) -> Vec<u8> {
    compress_to_vec(data, CompressionLevel::Fastest)
}

/// A piece of a zstd file that decoders have to skip.
fn skippable(size: usize) -> Vec<u8> {
    [&[0x53, 0x2a, 0x4d, 0x18][..], &(size as u32).to_le_bytes(), &vec![7; size]].concat()
}

#[test]
fn every_kind_of_compression_gives_the_same_archive() {
    let tar = example();
    check(&image(std::slice::from_ref(&tar)).unwrap());
    let (one, two) = tar.split_at(200_000);
    let variants = [
        ("none", tar.clone()),
        ("gzip", gzip(&tar)),
        ("two gzip files in a row", [gzip(one), gzip(two)].concat()),
        ("zstd", zstd(&tar)),
        ("two zstd frames", [zstd(one), zstd(two)].concat()),
        (
            "zstd with frames to skip",
            [skippable(9), zstd(one), skippable(100_000), zstd(two), skippable(0)].concat(),
        ),
    ];
    let expected = unpack(&tar, usize::MAX).unwrap();
    for (name, data) in variants {
        for piece in [1, 511, 70_000, usize::MAX] {
            let actual = unpack(&data, piece).unwrap_or_else(|error| panic!("{name}: {error}"));
            assert!(actual == expected, "{name} in pieces of {piece}");
        }
    }
}

#[test]
fn an_archive_without_an_end_marker_works() {
    let tar = example();
    check(&image(&[tar[..tar.len() - 1024].to_vec()]).unwrap());
}

#[test]
fn layers_without_files_do_not_have_to_be_open() {
    let empty = Tar::new().finish();
    let fs = image(&[empty.clone(), example(), empty.clone(), empty]).unwrap();
    check(&fs);
    assert_eq!(fs.tree().layers().len(), 1);
    assert_eq!(paths(&image(&[]).unwrap()), "");
}

#[test]
fn damaged_data_is_refused() {
    let layer = gzip(&example());
    let damage = |edit: &dyn Fn(&mut Vec<u8>)| {
        let mut layer = layer.clone();
        edit(&mut layer);
        unpack(&layer, 999).map(drop).expect_err("not noticed").to_string()
    };
    assert!(damage(&|data| data.truncate(5000)).contains("ends too early"));
    assert!(damage(&|data| data.extend_from_slice(b"0123456789")).contains("gzip"));
    // Not every changed bit breaks the format. For the others, there are digests.
    damage(&|data| data[20..200].fill(0));
    assert!(unpack(b"BZh91AY", 10).err().unwrap().to_string().contains("bzip2"));
}

#[test]
fn nothing_is_above_the_top_directory() {
    let path = |path: &'static str| [("path", path.as_bytes())];
    let layer = Tar::new().pax(&path("../a")).file("x", "").pax(&path("b/../../c")).file("x", "");
    assert_eq!(paths(&stack(vec![layer])), "/a /c");
    // Symlinks can point anywhere, but never lead out of the image.
    let fs = stack(vec![Tar::new().symlink("up", "../../..").file("up/f", "x")]);
    assert_eq!(paths(&fs), "/f /up");
}

#[test]
fn a_name_that_is_too_long_is_refused_wherever_it_is() {
    let (longest, longer) = ("a".repeat(255), "a".repeat(256));
    let layer = |path: String| Tar::new().pax(&[("path", path.as_bytes())]).file("x", "").finish();
    assert!(image(&[layer(format!("{longest}/f"))]).is_ok());

    let refused = [
        ("a directory that only a path mentions", layer(format!("{longer}/f"))),
        ("one that the layer deletes", layer(format!(".wh.{longer}"))),
        // Docker creates the directory that a symlink points to, if a file is in it.
        ("the target of a symlink", Tar::new().symlink("l", &longer).file("l/f", "").finish()),
        ("the target of a hard link", Tar::new().hard_link("h", &format!("{longer}/f")).finish()),
    ];
    for (what, layer) in refused {
        let error = image(&[layer]).err().unwrap_or_else(|| panic!("{what} was accepted"));
        assert!(error.to_string().contains("longer than 255 bytes"), "{what}: {error}");
    }
}

#[test]
fn what_linux_would_not_accept_is_refused() {
    let layer = |key, value: &str| Tar::new().pax(&[(key, value.as_bytes())]);
    let link = |target: &str| layer("linkpath", target).symlink("l", "short").finish();
    let attribute = |value: &str| layer("SCHILY.xattr.user.a", value).file("f", "").finish();
    let (target, value) = ("a".repeat(4095), "a".repeat(65536));
    assert!(image(&[link(&target), attribute(&value)]).is_ok());

    let refused = [("target", link(&(target + "a"))), ("attribute", attribute(&(value + "a")))];
    for (what, layer) in refused {
        let error = image(&[layer]).err().unwrap_or_else(|| panic!("a long {what} was accepted"));
        assert!(error.to_string().contains("too long"), "{what}: {error}");
    }
}
