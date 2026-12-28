//! What /proc/sysvipc says about the objects of a container.

use super::Rights;
use crate::Result;
use crate::generated::{About, Text, put};
use crate::proc::machine;
use crate::shared_memory::PAGE;

pub fn segments(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}", machine::NO_SHARED_MEMORY);
    about.container.shared.each_segment(|id, segment| {
        let Rights { key, uid, gid, cuid, cgid, mode, .. } = segment.rights;
        put!(text, "{key:10} {id:10}  {mode:4o} {:21} ", segment.size);
        put!(text, "{:5} {:5}  {:5} ", segment.creator, segment.last, segment.uses);
        put!(text, "{uid:5} {gid:5} {cuid:5} {cgid:5} ");
        put!(text, "{:10} {:10} {:10} ", segment.attached, segment.detached, segment.changed);
        // Nobody knows which pages were ever used.
        put!(text, "{:21} {:21}\n", segment.size.next_multiple_of(PAGE as u64), 0);
    });
    Ok(())
}

pub fn semaphores(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}", machine::NO_SEMAPHORES);
    about.container.semaphores.each(|set| {
        let Rights { key, uid, gid, cuid, cgid, mode, .. } = set.rights;
        put!(text, "{key:10} {:10}  {mode:4o} {:10} ", set.id, set.count);
        put!(text, "{uid:5} {gid:5} {cuid:5} {cgid:5} {:10} {:10}\n", set.used, set.changed);
    });
    Ok(())
}

pub fn queues(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}", machine::NO_QUEUES);
    about.container.messages.each(|id, queue| {
        let Rights { key, uid, gid, cuid, cgid, mode, .. } = queue.rights;
        put!(text, "{key:10} {id:10}  {mode:4o}  {:10} {:10} ", queue.bytes, queue.count);
        put!(text, "{:5} {:5} ", queue.last_sender, queue.last_receiver);
        put!(text, "{uid:5} {gid:5} {cuid:5} {cgid:5} ");
        put!(text, "{:10} {:10} {:10}\n", queue.sent, queue.received, queue.changed);
    });
    Ok(())
}
