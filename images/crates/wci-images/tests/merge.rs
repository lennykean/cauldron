//! What a stack of layers looks like. `test/compare.ts` checks the same rules against Docker.

mod common;
use common::*;
use wci_files::file_system::Error;

#[test]
fn a_deletion_hides_a_file_or_a_whole_directory() {
    let fs = stack(vec![
        Tar::new().directory("a", 0o755).file("a/1", "x").file("a/2", "x").file("b/c/3", "x"),
        Tar::new().file("a/.wh.1", "").file(".wh.b", ""),
    ]);
    assert_eq!(paths(&fs), "/a /a/2");
    assert_eq!(find(&fs, "a/1"), Err(Error::NOT_FOUND));
    assert_eq!(find(&fs, "a/.wh.1"), Err(Error::NOT_FOUND));
}

#[test]
fn a_deletion_does_not_affect_its_own_layer_or_higher_ones() {
    for order in [[".wh.f", "f"], ["f", ".wh.f"]] {
        let mut top = Tar::new();
        for name in order {
            top = top.file(name, if name == "f" { "new" } else { "" });
        }
        let fs = stack(vec![Tar::new().file("f", "old"), top]);
        assert_eq!(text(&fs, "f"), "new");
    }
    let fs = stack(vec![
        Tar::new().file("f", "1"),
        Tar::new().file(".wh.f", ""),
        Tar::new().file("f", "3"),
    ]);
    assert_eq!(text(&fs, "f"), "3");
}

#[test]
fn an_opaque_directory_hides_everything_below_it() {
    let bottom = || Tar::new().directory("d", 0o700).file("d/old", "x").file("d/sub/old", "x");
    let marker = "d/.wh..wh..opq";
    for top in [
        Tar::new().directory("d", 0o711).file(marker, "").file("d/new", "x"),
        Tar::new().directory("d", 0o711).file("d/new", "x").file(marker, ""),
        Tar::new().file(marker, "").file("d/new", "x").directory("d", 0o711),
    ] {
        let fs = stack(vec![bottom(), top, Tar::new().file("d/sub/newer", "x")]);
        assert_eq!(paths(&fs), "/d /d/new /d/sub /d/sub/newer");
        assert_eq!(attributes(&fs, "d").permissions, 0o711);
    }
}

#[test]
fn a_directory_that_was_replaced_does_not_come_back() {
    let fs = stack(vec![
        Tar::new().directory("x", 0o755).file("x/old", "1"),
        Tar::new().file("x", "a file"),
        Tar::new().directory("x", 0o755).file("x/new", "3"),
    ]);
    assert_eq!(paths(&fs), "/x /x/new");
}

#[test]
fn a_higher_layer_changes_a_directory_but_keeps_its_contents() {
    let fs = stack(vec![
        Tar::new().directory("d", 0o755).file("d/f", "x"),
        Tar::new().directory("d", 0o1777),
    ]);
    assert_eq!(paths(&fs), "/d /d/f");
    assert_eq!(attributes(&fs, "d").permissions, 0o1777);
}

#[test]
fn a_directory_that_is_only_implied_keeps_its_attributes() {
    let fs = stack(vec![Tar::new().directory("d", 0o700), Tar::new().file("d/e/f", "x")]);
    assert_eq!(attributes(&fs, "d").permissions, 0o700);
    assert_eq!(attributes(&fs, "d/e").permissions, 0o755);
}

#[test]
fn hard_links_are_one_file_with_several_names() {
    let fs = stack(vec![
        Tar::new().file("a", "data").hard_link("d/b", "a").hard_link("c", "d/b"),
        Tar::new().file("a", "changed"),
    ]);
    let [a, b, c] = ["a", "d/b", "c"].map(|path| find(&fs, path).unwrap());
    assert_eq!(b, c);
    assert_ne!(a, b);
    assert_eq!((text(&fs, "a"), text(&fs, "c")), ("changed".into(), "data".into()));
    // The third name is gone, because the upper layer replaced it.
    assert_eq!(attributes(&fs, "c").links, 2);
    assert_eq!(attributes(&fs, "a").links, 1);
    // The top directory, its own `.`, and the `..` of `d`.
    assert_eq!(attributes(&fs, "").links, 3);
}

#[test]
fn files_can_be_added_through_a_symlink_in_the_same_layer() {
    let fs = stack(vec![
        Tar::new()
            .directory("usr/lib", 0o755)
            .symlink("lib", "usr/lib")
            .symlink("usr/up", "../lib")
            .file("lib/one", "1")
            .file("usr/up/two", "2"),
    ]);
    assert_eq!(paths(&fs), "/lib /usr /usr/lib /usr/lib/one /usr/lib/two /usr/up");
    assert_eq!(text(&fs, "usr/up/one"), "1");
    assert_eq!(target(&fs, "lib"), b"usr/lib");
    // `..` leads to the directory that contains this one.
    assert_eq!(find(&fs, "usr/lib/.."), find(&fs, "usr"));
    assert_eq!(find(&fs, "../../usr/lib/../.."), find(&fs, "/"));
}

#[test]
fn files_that_aufs_left_behind_are_hidden_but_can_be_linked_to() {
    let fs = stack(vec![
        Tar::new()
            .file(".wh..wh.aufs", "")
            .directory(".wh..wh.plnk", 0o700)
            .file(".wh..wh.plnk/12.34", "data")
            .hard_link("one", ".wh..wh.plnk/12.34")
            .hard_link("two", ".wh..wh.plnk/12.34"),
    ]);
    assert_eq!(paths(&fs), "/one /two");
    assert_eq!(text(&fs, "two"), "data");
}

#[test]
fn a_later_entry_for_the_same_path_wins() {
    let fs = stack(vec![
        Tar::new()
            .file("f", "first")
            .file("./f", "second")
            .directory("d", 0o700)
            .file("d/f", "x")
            .directory("d", 0o755)
            .directory("e", 0o755)
            .file("e/f", "x")
            .file("e", "not a directory any more"),
    ]);
    assert_eq!(paths(&fs), "/d /d/f /e /f");
    assert_eq!(text(&fs, "f"), "second");
}

#[test]
fn node_numbers_do_not_depend_on_how_the_image_was_put_together() {
    let one = stack(vec![Tar::new().file("b/x", "1").file("a", "2").file("c", "3")]);
    let two = stack(vec![
        Tar::new().file("c", "3").file("gone", "4").file("b/y", "5"),
        Tar::new().file(".wh.gone", "").file("b/.wh.y", ""),
        Tar::new().file("a", "2").file("b/x", "1"),
    ]);
    for path in ["", "a", "b", "b/x", "c"] {
        assert_eq!(find(&one, path), find(&two, path));
    }
}
