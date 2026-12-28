//! Code that the program makes or changes itself, for example a compiler for JavaScript.
//!
//! Each translation of such code has a word in the memory of the process, and looks at it each time
//! before it runs. When the code changes, the word becomes 0. So all threads know about it at once,
//! although each one has a function table of its own. The [`Mark`]s say which code a word is for.
//!
//! A translation can have code from several places, because it follows jumps, and small functions
//! become a part of their callers. It gets a mark for each place. With one mark from the first place
//! to the last, Java's compiler made it invalid whenever it wrote anything in between.
//!
//! Code from a file does not need any of this: it only changes together with the memory map,
//! and then JavaScript takes the old translations out of the tables.

use alloc::boxed::Box;
use core::ops::Range;
use core::ptr::null;
use core::sync::atomic::{AtomicBool, AtomicPtr, AtomicU32, AtomicU64, Ordering::*};

struct Mark {
    /// 1 until the code changes, here or in another place of the same translation.
    word: &'static AtomicU32,
    /// The code is between these addresses.
    low: u32,
    high: u32,
    next: Link,
}

type Link = AtomicPtr<Mark>;

/// The marks whose word is 1, and some whose word became 0 because of another mark.
///
/// A compiler says for each 64 bytes that it has written that they have changed, and there can be
/// 100,000 marks. So they are in many lists, and a change only looks at a few of them.
struct Marks {
    /// The marks that begin in a part of the memory. Parts that are `PARTS` apart share a list.
    lists: [Link; PARTS],
    /// Those that are longer than a part.
    long: Link,
    is_locked: AtomicBool,
    /// Goes up with every change.
    count: AtomicU32,
    /// The latest changes by their number, see [`entry`].
    recent: [AtomicU64; RECENT],
}

const PARTS: usize = 4096;
const RECENT: usize = 256;
const PART_SHIFT: u32 = 14;

static MARKS: Marks = Marks {
    lists: [const { Link::new(null::<Mark>().cast_mut()) }; PARTS],
    long: Link::new(null::<Mark>().cast_mut()),
    is_locked: AtomicBool::new(false),
    count: AtomicU32::new(0),
    recent: [const { AtomicU64::new(0) }; RECENT],
};

impl Marks {
    /// Runs something that changes lists. It must not allocate memory: somebody who changes
    /// the memory map can be waiting for this lock.
    fn with<R>(&self, work: impl FnOnce() -> R) -> R {
        while self.is_locked.compare_exchange_weak(false, true, Acquire, Relaxed).is_err() {
            core::hint::spin_loop();
        }
        let result = work();
        self.is_locked.store(false, Release);
        result
    }

    fn list_for(&self, low: u32, high: u32) -> &Link {
        if high - low > 1 << PART_SHIFT {
            return &self.long;
        }
        &self.lists[(low >> PART_SHIFT) as usize % PARTS]
    }

    /// The lists with all marks that can have code in a range.
    fn lists_for(&self, range: &Range<u32>) -> impl Iterator<Item = &Link> + Clone {
        // A mark can begin in the part before.
        let first = (range.start >> PART_SHIFT).saturating_sub(1) as usize;
        let last = ((range.end - 1) >> PART_SHIFT) as usize;
        let lists = (first..=last).take(PARTS).map(|part| &self.lists[part % PARTS]);
        core::iter::once(&self.long).chain(lists)
    }
}

/// Takes the marks with code in this range out of a list, and sets their words to 0. Only for
/// the thread that has the lock. Returns whether there were any.
fn take_out(list: &Link, range: &Range<u32>) -> bool {
    let mut place = list;
    let mut found = false;
    // Marks are never freed.
    while let Some(mark) = unsafe { place.load(SeqCst).as_ref() } {
        let is_outside = mark.high <= range.start || range.end <= mark.low;
        if is_outside && mark.word.load(SeqCst) != 0 {
            place = &mark.next;
            continue;
        }
        found |= !is_outside && mark.word.load(SeqCst) != 0;
        mark.word.store(0, SeqCst);
        place.store(mark.next.load(SeqCst), SeqCst);
    }
    found
}

/// How many changes there were.
pub fn count() -> u32 {
    MARKS.count.load(SeqCst)
}

/// Makes a word for a translation of the code in these ranges. `since` is the number of changes
/// from before anybody has read the code. The word is never freed, because the table of any thread
/// can still have the translation.
pub fn watch(places: &[Range<u32>], since: u32) -> &'static AtomicU32 {
    let word: &AtomicU32 = Box::leak(Box::new(AtomicU32::new(1)));
    for &Range { start: low, end: high } in places {
        let mark: &Mark = Box::leak(Box::new(Mark { word, low, high, next: Link::default() }));
        MARKS.with(|| {
            let list = MARKS.list_for(low, high);
            mark.next.store(list.load(SeqCst), SeqCst);
            list.store((mark as *const Mark).cast_mut(), SeqCst);
        });
    }
    if has_changed(places, since) {
        word.store(0, SeqCst);
    }
    word
}

/// The first and the last line of 64 bytes of a change, and the end of its number. So nobody takes an
/// older change in the same place for it.
const fn entry(number: u32, start: u32, last: u32) -> u64 {
    (number as u64 & 0xFFF) << 52 | (last as u64 >> 6) << 26 | start as u64 >> 6
}

/// Has any of this code changed since there were so many changes? Says yes if it is not certain.
fn has_changed(places: &[Range<u32>], since: u32) -> bool {
    let now = count();
    let news = now.wrapping_sub(since);
    news as usize > RECENT
        || (0..news).any(|back| {
            let number = now.wrapping_sub(back);
            let change = MARKS.recent[number as usize % RECENT].load(SeqCst);
            // Its thread has counted it, but has not said yet where it is. Or it is a newer one.
            if change >> 52 != number as u64 & 0xFFF {
                return true;
            }
            let (first, last) = (change as u32 & 0x3FF_FFFF, (change >> 26) as u32 & 0x3FF_FFFF);
            places.iter().any(|place| place.start >> 6 <= last && first <= (place.end - 1) >> 6)
        })
}

/// The code between two addresses is different from now on, or gone. This counts for all
/// threads of the process, before it returns.
///
/// Whoever runs code calls it when the program says that it has changed some. The memory map
/// calls it when code is unmapped, replaced, or becomes writable.
///
/// Returns whether there was a translation. It can be one that is running right now.
pub fn changed(start: u64, length: u64) -> bool {
    let (start, end) = (start as u32, (start as u32 as u64 + length).min(u32::MAX as u64) as u32);
    let number = MARKS.count.fetch_add(1, SeqCst).wrapping_add(1);
    let change = entry(number, start, end.saturating_sub(1).max(start));
    MARKS.recent[number as usize % RECENT].store(change, SeqCst);
    if start == end {
        return false;
    }
    let range = start..end;
    let lists = MARKS.lists_for(&range);
    // Most changes are to new code that nobody has translated yet, and end here.
    if lists.clone().all(|list| list.load(SeqCst).is_null()) {
        return false;
    }
    // The marks can be in memory that another thread has just added.
    crate::memory::notice_growth();
    MARKS.with(|| lists.fold(false, |found, list| take_out(list, &range) | found))
}

/// For the child after `fork`: its function table has no translation of such code, and another
/// thread of the parent may have been in the middle of something.
pub fn forget() {
    MARKS
        .lists
        .iter()
        .chain([&MARKS.long])
        .for_each(|list| list.store(null::<Mark>().cast_mut(), Relaxed));
    MARKS.is_locked.store(false, SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;
    extern crate std;
    use std::sync::Mutex;

    /// All tests use the same marks.
    static ONE_TEST: Mutex<()> = Mutex::new(());

    fn is_empty() -> bool {
        MARKS.lists_for(&(0..u32::MAX)).all(|list| list.load(SeqCst).is_null())
    }

    /// Marks of all lengths, against a plain list.
    #[test]
    fn a_change_finds_all_marks() {
        let _alone = ONE_TEST.lock();
        let mut state = 1u32;
        let mut random = |limit: u32| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 8) % limit
        };
        // Some are 64 MB apart, and share a list.
        let mut place = || (random(3) << 26) + (random(1 << 17) & !3);
        let mut marks = std::vec::Vec::new();
        for round in 0..3000 {
            let low = place();
            let length = 4 << (place() >> 2) % 16;
            marks.push((low, low + length, watch(&[low..low + length], count())));
            let (start, length) = (place() & !63, if round % 50 == 0 { 1 << 20 } else { 64 });
            let is_hit =
                |&(low, high, _): &(u32, u32, &AtomicU32)| start < high && low < start + length;
            assert_eq!(changed(start as u64, length as u64), marks.iter().any(is_hit));
            marks.retain(|mark| !is_hit(mark) || mark.2.load(SeqCst) != 0);
            assert!(marks.iter().all(|mark| !is_hit(mark) && mark.2.load(SeqCst) == 1));
        }
        assert!(changed(0, 1 << 32));
        assert!(is_empty());
    }

    #[test]
    fn a_change_reaches_the_translations_that_it_touches() {
        let _alone = ONE_TEST.lock();
        let words = [(0x1000, 0x1080), (0x1080, 0x3_0000), (0x1080, 0x1084)]
            .map(|(low, high)| watch(&[low..high], count()));
        let state = || words.map(|word| word.load(SeqCst));
        assert!(!changed(0x0F00, 0x100));
        assert!(!changed(0x3_0000, 64));
        assert_eq!(state(), [1, 1, 1]);
        assert!(changed(0x1040, 64));
        assert_eq!(state(), [0, 1, 1]);
        // It is already known that this one is outdated.
        assert!(!changed(0x1040, 64));
        assert!(changed(0x2000, 4));
        assert_eq!(state(), [0, 0, 1]);
        assert!(changed(0, 1 << 32));
        assert_eq!(state(), [0, 0, 0]);
        assert!(is_empty());

        // A change during the translation counts too.
        let since = count();
        changed(0x9000, 64);
        assert_eq!(watch(&[0x9000..0x9040], since).load(SeqCst), 0);
        changed(0, 1 << 32);
    }

    /// A caller, and a small function far away that is a part of its translation.
    #[test]
    fn what_lies_between_two_places_does_not_matter() {
        let _alone = ONE_TEST.lock();
        let places = [0x1_0000..0x1_0040, 0x90_0000..0x90_0010];
        let word = watch(&places, count());
        for start in [0xFFC0u32, 0x1_0040, 0x50_0000, 0x8F_FFC0, 0x90_0040] {
            assert!(!changed(start as u64, 64), "{start:x}");
        }
        assert_eq!(word.load(SeqCst), 1);
        assert!(changed(0x90_0000, 64));
        assert_eq!(word.load(SeqCst), 0);
        // The other mark of this translation says nothing new.
        assert!(!changed(0x1_0000, 64));
        assert!(is_empty());
    }

    /// Others change code all the time while somebody translates.
    #[test]
    fn only_a_change_of_the_same_code_during_a_translation_counts() {
        let _alone = ONE_TEST.lock();
        let is_valid = |change: &dyn Fn()| {
            let since = count();
            change();
            let is_valid = watch(&[0x9010..0x9040, 0x2_0000..0x2_0040], since).load(SeqCst) == 1;
            changed(0, 1 << 32);
            is_valid
        };
        assert!(is_valid(&|| ()));
        assert!(is_valid(
            &|| (0..RECENT as u64).for_each(|line| drop(changed(0xA000 + 64 * line, 64)))
        ));
        assert!(!is_valid(
            &|| (0..=RECENT as u64).for_each(|line| drop(changed(0xA000 + 64 * line, 64)))
        ));
        assert!(!is_valid(&|| drop(changed(0x2_0000, 64))));
        assert!(!is_valid(&|| drop(changed(0, 1 << 32))));
        // The same line, also when the change is in front of the code.
        assert!(!is_valid(&|| drop(changed(0x9000, 4))));
        // A thread has counted its change, and has not said where.
        assert!(!is_valid(&|| drop(MARKS.count.fetch_add(1, SeqCst))));
    }

    /// While a thread translates code that goes over two lines, somebody changes the first line
    /// and then the second. That has to reach the older translation of the second one, too.
    #[test]
    fn a_new_translation_does_not_hide_another_one() {
        let _alone = ONE_TEST.lock();
        let is_over = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !is_over.load(SeqCst) {
                    let word = watch(&[0xA000..0xA080], count());
                    while word.load(SeqCst) == 1 && !is_over.load(SeqCst) {
                        core::hint::spin_loop();
                    }
                }
            });
            for round in 0..20_000 {
                watch(&[0xA000..0xA040], count());
                let word = watch(&[0xA040..0xA080], count());
                changed(0xA000, 64);
                changed(0xA040, 64);
                let is_right = word.load(SeqCst) == 0;
                if !is_right || round == 19_999 {
                    is_over.store(true, SeqCst);
                }
                assert!(is_right, "round {round}: the older translation goes on");
            }
        });
        changed(0, 1 << 32);
        assert!(is_empty());
    }
}
