use super::*;
use wci_api::terminals::BlockedBy;

const SMALL: Size = Size { rows: 4, columns: 10 };

/// The last letter has to wait for accents, unless a sequence comes after it.
const NOTHING: &str = "\x1b[?2026l";

fn screen(output: &str) -> Screen {
    let mut screen = Screen::new(SMALL, 1000);
    screen.write(output.as_bytes());
    screen.write(NOTHING.as_bytes());
    screen
}

/// The picture of a terminal after this output, with `^` for ESC. A second terminal that gets the
/// picture instead of the output has the same one.
fn picture(output: &str) -> String {
    let screen = screen(output);
    let picture = readable(&screen);
    let mut second = Screen::new(screen.size(), 1000);
    second.write(&screen.picture());
    assert_eq!(readable(&second), picture, "the picture of the picture");
    picture
}

fn readable(screen: &Screen) -> String {
    String::from_utf8(screen.picture()).unwrap().replace('\x1b', "^").replace("\r\n", "|")
}

#[test]
fn shows_what_is_on_the_screen() {
    assert_eq!(picture("$ ls\r\na  b\r\n$ "), "$ ls|a  b|$^[3;3H^[0m");
    assert_eq!(picture("one\rtwo\x1b[K"), "two^[1;4H^[0m");
    assert_eq!(picture("a\x1b[31mb\x1b[1mc\x1b[0md"), "a^[0;31mb^[0;1;31mc^[0md^[1;5H^[0m");
    let colors = "\x1b[38;5;200ma\x1b[48;2;1;2;3mb";
    let look = "^[0;38;5;200;48;2;1;2;3m";
    assert_eq!(picture(colors), format!("^[0;38;5;200ma{look}b^[0m^[1;3H{look}"));
}

/// Whoever starts a program gets everything from the beginning, also its questions.
#[test]
fn there_is_no_picture_before_the_first_output() {
    assert!(Screen::new(SMALL, 1000).picture().is_empty());
}

#[test]
fn lines_that_have_left_the_screen_come_first() {
    assert_eq!(picture("1\r\n2\r\n3\r\n4\r\n5\r\n6"), "1|2|3|4|5|6^[4;2H^[0m");
    // Those before a screen that is nearly empty must not be on it.
    let cleared = "1\r\n2\r\n3\r\n4\r\n5\x1b[H\x1b[J$ ";
    assert_eq!(picture(cleared), "1|$|||^[1;3H^[0m");
    let many: String = (1..=80).map(|number| format!("{number}\r\n")).collect();
    let all = picture(&format!("{many}\x1b[H\x1b[J$ "));
    assert!(all.starts_with("1|2|3|") && all.ends_with("76|77|$|||^[1;3H^[0m"), "{all}");
    assert_eq!(picture("1\r\n2\r\n3\r\n4\r\n5\x1b[H\x1b[J\x1b[3J$ "), "$^[1;3H^[0m");
}

#[test]
fn long_lines_stay_one_line() {
    assert_eq!(picture("0123456789abc\r\nx"), "0123456789abc|x^[3;2H^[0m");
    let long = "0123456789".repeat(6);
    assert_eq!(picture(&format!("{long}\r\nx")), format!("{long}|x^[4;2H^[0m"));
}

/// What was erased only has a background, whatever the text looked like then.
#[test]
fn erased_text_is_not_underlined() {
    assert_eq!(picture("\x1b[4;7ma b\x1b[K"), "^[0;4;7ma b^[0m^[1;4H^[0;4;7m");
    assert_eq!(picture("\x1b[7mabc\x1b[1;2H\x1b[X"), "^[0;7ma^[0m ^[0;7mc^[0m^[1;2H^[0;7m");
    assert_eq!(picture("\x1b[7;41ma\x1b[1K\x1b[m"), "^[0;41m  ^[0m^[1;2H^[0m");
    assert_eq!(picture("\x1b[1ma b"), "^[0;1ma b^[0m^[1;4H^[0;1m");
}

/// The next character goes to the next line, although the cursor is still in this one.
#[test]
fn a_full_line_waits_for_the_next_character() {
    assert_eq!(picture("0123456789"), "0123456789^[1;10H^[0m9^[0m");
    assert_eq!(picture("01234567世"), "01234567世^[1;9H^[0m世^[0m");
    assert_eq!(picture("012345678e\u{301}"), "012345678e\u{301}^[1;10H^[0me\u{301}^[0m");
}

#[test]
fn the_history_has_a_limit() {
    let mut screen = Screen::new(SMALL, 200);
    for number in 0..1000 {
        screen.write(format!("\x1b[31mline {number}\x1b[0m\r\n").as_bytes());
    }
    let picture = readable(&screen);
    assert!(picture.starts_with("^[0;31mline 9"), "{picture}");
    assert!(picture.contains("line 999"), "{picture}");
}

#[test]
fn a_program_that_fills_the_screen_has_one_of_its_own() {
    let output = "$ vi\r\n\x1b[?1049h\x1b[H\x1b[2Jtext\x1b[4;1H:";
    assert_eq!(picture(output), "$ vi^[2;1H^[0m^[?1049h^[H^[0mtext|||:^[4;2H^[0m");
    let after = format!("{output}\x1b[?1049l$ ");
    assert_eq!(picture(&after), "$ vi|$^[2;1H^[0m^7^[2;3H^[0m");
    assert!(picture("$ \x1b[?47hx\x1b[?47l").starts_with("$^["), "the oldest way");
}

#[test]
fn remembers_what_programs_switch_on() {
    assert_eq!(picture("\x1b[?1000h\x1b[?1006hx"), "x^[1;2H^[0m^[?1000h^[?1006h");
    assert_eq!(picture("\x1b[?1000h\x1b[?1000lx"), "x^[1;2H^[0m^[?1000l");
    assert_eq!(picture("\x1b[?2004h\x1b[?25l\x1b[?1hx"), "x^[1;2H^[0m^[?25l^[?1h^[?2004h");
    assert_eq!(picture("\x1b[5 q\x1b[3 q\x1b=x"), "x^[1;2H^[0m^[3 q^=");
    assert_eq!(picture("\x1b[>1u\x1b[>5u\x1b[<ux"), "x^[>1u^[1;2H^[0m");
    assert_eq!(picture("\x1b[=5;1u\x1b[=1;3ux"), "x^[=4;1u^[1;2H^[0m");
    assert_eq!(picture("\x1b[2;3rx"), "x^[2;3r^[1;2H^[0m");
    assert_eq!(picture("\x1b[2;3r\x1b[?6hx"), "|x^[2;3r^[?6h^[1;2H^[0m", "lines count from there");
    assert_eq!(picture("a\x1b[1m\x1b7\r\n\x1b[0m"), "a^[1;2H^[0;1m^7^[2;1H^[0m");
    assert_eq!(picture("\x1b[?2026hx"), "x^[1;2H^[0m", "only for a moment");
    assert_eq!(picture("\x1b[?1000h\x1b[>1u\x1bcx"), "x^[1;2H^[0m", "everything is off again");
}

#[test]
fn has_titles_folders_and_prompts() {
    let screen = screen("\x1b]0;one\x07\x1b]2;two\x1b\\");
    assert_eq!(screen.title(), "two");
    assert_eq!(picture("\x1b]2;two\x07x"), "x^[1;2H^[0m^]2;two\x07");
    let folder = "\x1b]7;file://box/app\x07\x1b]633;P;Cwd=/app\x07";
    assert_eq!(picture(folder), "^[1;1H^[0m^]7;file://box/app\x07^]633;P;Cwd=/app\x07");
    let prompt = "\x1b]133;A\x07$ \x1b]133;B\x07ls\r\n\x1b]133;C\x07a\r\n";
    assert_eq!(picture(prompt), "^]133;A\x07$ ^]133;B\x07ls|^]133;C\x07a^[3;1H^[0m");
    let waits = "\x1b]133;A\x07$ \x1b]133;B\x07";
    assert_eq!(picture(waits), "^]133;A\x07$^[1;3H^[0m^]133;B\x07");
    let edits = "$ vi\r\n\x1b]133;C\x07\x1b[?1049hx";
    let while_it_edits = "$ vi^[2;1H^[0m^]133;C\x07^[?1049h^[H^[0m|x^[2;2H^[0m";
    assert_eq!(picture(edits), while_it_edits, "the mark is on the main screen");
}

/// The bell, the clipboard, notifications and questions belong to the moment in which they came.
#[test]
fn nothing_happens_again() {
    let output =
        "\x07\x1b]9;done\x07\x1b]52;c;aGk=\x07\x1b[c\x1b[6n\x1b]11;?\x07\x1b[?u\x1b]7501;?\x1b\\x";
    assert_eq!(picture(output), "x^[1;2H^[0m");
}

#[test]
fn knows_the_last_status() {
    let mut screen = Screen::new(SMALL, 1000);
    let mut report = |text: &str| {
        screen.write(format!("\x1b]7501;{text}\x1b\\").as_bytes());
        let all = screen.status().map(|it| format!("{}{:?}", it.id, it.state));
        (all.collect::<Vec<_>>().join(" "), screen.take_news())
    };
    assert_eq!(report("state=working:app=claude"), ("Working".into(), true));
    assert_eq!(report("state=working:app=claude"), ("Working".into(), false));
    assert_eq!(report("state=idle"), ("Idle".into(), true));
    assert_eq!(report("id=a/1:state=done"), ("Idle a/1Done".into(), true));
    assert_eq!(report("id=a:state=error"), ("Idle a/1Done aError".into(), true));
    assert_eq!(report("id=a:state=clear"), ("Idle".into(), true), "with those below it");
    assert_eq!(report("state=what"), ("Idle".into(), false));
    assert_eq!(report("id=a//b:state=done"), ("Idle".into(), false));
    assert_eq!(report("state=done:msg=no base64"), ("Idle".into(), false));

    screen.write(b"\x1b]7501;id=b:state=done\x1b\\");
    assert!(readable(&screen).ends_with("^]7501;state=idle^\\^]7501;id=b:state=done^\\"));
    screen.write(b"\x1b]133;A\x07$ ");
    assert_eq!(screen.status().count(), 1, "the program has ended, and only this was done");
}

#[test]
fn knows_how_long_something_takes() {
    let mut screen = Screen::new(SMALL, 1000);
    let mut report = |now: u64, text: &str| {
        screen.set_time(now);
        screen.write(format!("\x1b]7501;{text}\x1b\\").as_bytes());
        let status = screen.status().next().unwrap();
        (status.since, status.began)
    };
    let (one, two) = ("state=blocked:msg=b25l", "state=blocked:msg=dHdv");
    assert_eq!(report(10, one), (10, None), "it asks something before its first prompt");
    assert_eq!(report(20, "state=idle"), (20, None));
    assert_eq!(report(30, "state=working"), (30, Some(30)));
    assert_eq!(report(40, "state=working:progress=50"), (30, Some(30)));
    assert_eq!(report(50, one), (50, Some(30)));
    assert_eq!(report(60, two), (60, Some(30)), "another question");
    assert_eq!(report(70, "state=working"), (70, Some(30)));
    assert_eq!(report(80, "state=done"), (80, Some(30)));
    assert_eq!(report(90, "state=idle"), (80, Some(30)), "it is still done");
    assert_eq!(report(100, "state=working"), (100, Some(100)), "the next prompt");
    assert_eq!(report(110, "state=idle"), (110, Some(100)));
    assert_eq!(report(120, one), (120, None), "somebody has opened a dialog");
    assert_eq!(report(130, "state=idle"), (130, None));
}

#[test]
fn reads_what_a_program_waits_for() {
    // "approve Bash: ls" and a title with a character that turns the text around.
    let message = "YXBwcm92ZSBCYXNoOiBscw==";
    let title = "4oCuZXZpbA==";
    let output = format!(
        "\x1b]7501;state=blocked:kind=permission:app=claude-code:progress=40:title={title}:msg={message}\x07"
    );
    let screen = screen(&output);
    let status = screen.status().next().unwrap();
    assert_eq!(status.kind, Some(BlockedBy::Permission));
    assert_eq!(status.app.as_deref(), Some("claude-code"));
    assert_eq!(status.progress, Some(40));
    assert_eq!(status.title.as_deref(), Some("evil"));
    assert_eq!(status.message.as_deref(), Some("approve Bash: ls"));
}

#[test]
fn answers_when_nobody_else_does() {
    let mut screen = screen("ab\x1b[c\x1b[>c\x1b[5n\r\n\x1b[6n\x1b[?6n\x1b]7501;?\x1b\\");
    let answers = "\x1b[?1;2c\x1b[>0;276;0c\x1b[0n\x1b[2;1R\x1b[?2;1R\x1b]7501;?\x1b\\";
    assert_eq!(screen.take_answers(false), answers);
    assert_eq!(screen.take_answers(false), "");
    screen.write(b"\x1b[c\x1b]7501;?\x1b\\");
    let status = "\x1b]7501;?\x1b\\";
    assert_eq!(screen.take_answers(true), status, "no terminal knows this one");

    // A terminal can show what is typed, and this answer is the same as its question.
    screen.write(format!("\r\n{status}").as_bytes());
    assert_eq!(screen.take_answers(true), status);
    screen.write(status.as_bytes());
    assert_eq!(screen.take_answers(true), "", "that was the answer");
}

#[test]
fn accents_belong_to_the_character_before() {
    assert_eq!(picture("e\u{301}te\u{301}!"), "e\u{301}te\u{301}!^[1;5H^[0m");
    assert_eq!(picture("e\u{301}\rat"), "at^[1;3H^[0m", "another character is there now");
    assert_eq!(picture("\u{301}a"), "a^[1;2H^[0m");
    assert_eq!(picture("世\u{301}a"), "世\u{301}a^[1;4H^[0m");

    // This one can still get one.
    let mut screen = Screen::new(SMALL, 1000);
    screen.write(b"ae");
    assert_eq!(readable(&screen), "a^[1;2H^[0me");
    screen.write("\u{301}!\x1b[m".as_bytes());
    assert_eq!(readable(&screen), "ae\u{301}!^[1;4H^[0m");
}

/// More different ones than there is room for, but never all at once.
#[test]
fn accents_make_room_for_others() {
    let mut screen = Screen::new(SMALL, 1000);
    let accents = || (0x300..0x36f).filter_map(char::from_u32);
    for first in accents() {
        for second in accents() {
            screen.write(format!("a{first}{second}\r").as_bytes());
        }
    }
    assert_eq!(readable(&screen), "a\u{36e}\u{36e}^[1;1H^[0m");
}

#[test]
fn output_can_be_cut_anywhere() {
    let output = "é世\x1b[31mred\x1b]2;a title\x1b\\\x1b[0mx\r\n";
    let whole = readable(&screen(output));
    for at in 1..output.len() {
        let mut first = Screen::new(SMALL, 1000);
        first.write(&output.as_bytes()[..at]);
        // Whoever comes at this moment gets the picture, and then the rest.
        let mut second = Screen::new(SMALL, 1000);
        second.write(&first.picture());
        for screen in [&mut first, &mut second] {
            screen.write(&output.as_bytes()[at..]);
            assert_eq!(readable(screen), whole, "cut at {at}");
        }
    }
}

#[test]
fn bytes_that_are_no_text_do_no_harm() {
    let mut screen = Screen::new(SMALL, 1000);
    screen.write(b"a\xffb\xe4\xb8c\x1b[\xff31m\x1b]2;\xc3\x07d");
    assert!(readable(&screen).starts_with("a\u{fffd}b\u{fffd}c"));
}

#[test]
fn another_size_moves_the_text() {
    let mut screen = screen("0123456789abc\r\n$ ");
    screen.resize(Size { rows: 4, columns: 5 });
    assert_eq!(readable(&screen), "0123456789abc|$|^[3;3H^[0m");
    screen.resize(Size { rows: 2, columns: 20 });
    assert_eq!(readable(&screen), "0123456789abc|$^[2;3H^[0m");
    assert_eq!(screen.size(), Size { rows: 2, columns: 20 });
    assert_eq!(Screen::new(Size { rows: 0, columns: 0 }, 0).size(), Size { rows: 24, columns: 80 });
}

/// Random output, cut at random places: the picture of a picture is always the same.
#[test]
fn a_picture_is_as_good_as_the_output() {
    let parts = [
        "a",
        "word ",
        "世界",
        "e\u{301}",
        "\r\n",
        "\r",
        "\n",
        "\t",
        "\x08",
        "\x1b[A",
        "\x1b[3B",
        "\x1b[2C",
        "\x1b[D",
        "\x1b[H",
        "\x1b[3;4H",
        "\x1b[J",
        "\x1b[1J",
        "\x1b[2J",
        "\x1b[K",
        "\x1b[1K",
        "\x1b[L",
        "\x1b[M",
        "\x1b[2P",
        "\x1b[2@",
        "\x1b[X",
        "\x1b[31m",
        "\x1b[1;44m",
        "\x1b[7m",
        "\x1b[m",
        "\x1b[2;3r",
        "\x1b[r",
        "\x1bM",
        "\x1bD",
        "\x1b7",
        "\x1b8",
        "\x1b[?1049h",
        "\x1b[?1049l",
        "\x1b[?25l",
        "\x1b[?25h",
        "\x1b[?7l",
        "\x1b[?7h",
        "\x1b(0",
        "\x1b(B",
        "\x1b[4h",
        "\x1b[4l",
        "\x1b[?1003h",
        "\x1b[>1u",
        "\x1b[<u",
        "\x1b]133;A\x07",
        "\x1b]2;title\x07",
        "0123456789",
    ];
    let mut state = 1_u64;
    let mut random = |below: usize| {
        state =
            state.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (state >> 33) as usize % below
    };
    for round in 0..1000 {
        let count = 1 + random(40);
        let output: String = (0..count).map(|_| parts[random(parts.len())]).collect();
        let mut screen = Screen::new(SMALL, 1000);
        let mut rest = output.as_bytes();
        while !rest.is_empty() {
            let (piece, after) = rest.split_at(1 + random(rest.len()));
            screen.write(piece);
            rest = after;
        }
        let picture = screen.picture();
        let mut second = Screen::new(SMALL, 1000);
        second.write(&picture);
        assert_eq!(readable(&second), readable(&screen), "round {round}: {output:?}");
    }
}
