//! `ppoll` and `pselect6`. The waiting itself is in crate::waiting.

use super::super::time::Timespec;
use super::{Args, read_mask};
use crate::abi::{EINTR, EINVAL, POLLERR, POLLHUP, POLLIN, POLLOUT, POLLPRI};
use crate::file_system::Time;
use crate::program::Address;
use crate::thread::Thread;
use crate::waiting::{self, Items, list, with_mask};
use crate::watchers::{POLLRDBAND, POLLRDNORM, POLLWRBAND, POLLWRNORM};
use crate::{Error, Result, clock};

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let (time, mask) = if number == 72 {
        (args.address(4)?, args.address(5)?)
    } else {
        (args.address(2)?, args.address(3)?)
    };
    let timeout = time.read_optional::<Timespec>()?.map(|timeout| timeout.nanoseconds()).transpose()?;
    let result = if number == 72 {
        // Two arguments in one: the address of the mask, and its size.
        let mask = match mask.read_optional::<[i64; 2]>()? {
            Some([mask, size]) => read_mask(Args([mask; 6]).address(0)?, size)?,
            None => None,
        };
        select(thread, args, timeout, mask)
    } else {
        let mask = read_mask(mask, args.long(4))?;
        waiting::poll(thread, args.address(0)?, args.uint(1) as usize, timeout, mask)
    };
    if matches!(result, Ok(_) | Err(Error(EINTR))) && timeout.is_some_and(|timeout| timeout > 0) {
        // Linux tells how much time was left. The C library hides that. It does not
        // matter if the program cannot be told, because it has its result.
        let left = thread.deadline_after(timeout).map_or(0, |until| (until - clock::now()).max(0));
        let _ = time.write(&Timespec::from_nanoseconds(left));
    }
    result.map(i64::from)
}

/// The three lists of `select`: what each one waits for, and what it reports.
const EVENTS: [(i32, i32); 3] = [
    (POLLIN | POLLRDNORM | POLLRDBAND, POLLIN | POLLRDNORM | POLLRDBAND | POLLHUP | POLLERR),
    (POLLOUT | POLLWRNORM | POLLWRBAND, POLLOUT | POLLWRNORM | POLLWRBAND | POLLERR),
    (POLLPRI, POLLPRI),
];

/// One word of a list has the bits of this many files.
const BITS: usize = 64;

/// `select`. Its lists have one bit for each number that a file can have.
fn select(thread: &'static Thread, args: &Args, timeout: Option<Time>, mask: Option<u64>) -> Result<i32> {
    let most = usize::try_from(args.int(0)).map_err(|_| Error(EINVAL))?;
    // Linux does not look at numbers that no file can have at the moment.
    let most = most.min(thread.process().files.size());
    let lists = [args.address(1)?, args.address(2)?, args.address(3)?];
    let place = |list: Address, word: usize| list.add((word * size_of::<u64>()) as u32);

    // Each word of the three lists, next to each other.
    let mut words = list([0u64; 3], most.div_ceil(BITS))?;
    let mut count = 0;
    for (index, word) in words.iter_mut().enumerate() {
        for (bits, list) in word.iter_mut().zip(lists) {
            if list != Address::NULL {
                *bits = place(list, index).read()?;
            }
            // The bits after the last file do not count.
            if (index + 1) * BITS > most {
                *bits &= (1 << (most % BITS)) - 1;
            }
        }
        count += (word[0] | word[1] | word[2]).count_ones() as usize;
    }

    let mut items = Items::new(count)?;
    let mut next = 0;
    for (index, word) in words.iter().enumerate() {
        let mut any = word[0] | word[1] | word[2];
        while any != 0 {
            let bit = any.trailing_zeros() as usize;
            any &= any - 1;
            let (mut wanted, mut counts) = (0, 0);
            for (bits, events) in word.iter().zip(EVENTS) {
                if bits >> bit & 1 != 0 {
                    wanted |= events.0;
                    counts |= events.1;
                }
            }
            items.set(next, thread, (index * BITS + bit) as i32, wanted, counts)?;
            next += 1;
        }
    }

    let until = thread.deadline_after(timeout);
    with_mask(thread, mask, || items.wait(thread, until))?;
    let asked = |fd: usize, list: usize| words[fd / BITS][list] >> (fd % BITS) & 1 != 0;
    let mut results = list([0u64; 3], words.len())?;
    let mut total = 0;
    for item in items.iter() {
        let fd = item.fd() as usize;
        for (list, events) in EVENTS.iter().enumerate() {
            if asked(fd, list) && item.found & events.1 != 0 {
                results[fd / BITS][list] |= 1 << (fd % BITS);
                total += 1;
            }
        }
    }
    for (index, word) in results.iter().enumerate() {
        for (bits, list) in word.iter().zip(lists) {
            if list != Address::NULL {
                place(list, index).write(bits)?;
            }
        }
    }
    Ok(total)
}
