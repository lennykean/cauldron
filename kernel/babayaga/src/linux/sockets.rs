//! Sockets: Unix, TCP, UDP, and netlink as far as programs use it to ask questions.
//! The functions are in ../sockets/.

use super::{Args, ENOSYS};
use crate::sockets::{self, Words};
use crate::thread::Thread;
use crate::{Error, Result};

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let words = Words::Long;
    let fd = args.int(0);
    let count = |result: Result<u32>| result.map(i64::from);
    let number_of = |result: Result<i32>| result.map(i64::from);
    let done = |result: Result<()>| result.map(|()| 0);
    match number {
        // socket, socketpair
        198 => number_of(sockets::create(thread, args.int(0), args.uint(1), args.int(2))),
        199 => done(sockets::create_pair(thread, args.int(0), args.uint(1), args.int(2), args.address(3)?)),
        // bind, listen, accept, connect
        200 => done(sockets::bind(thread, fd, args.address(1)?, args.uint(2))),
        201 => done(sockets::listen(thread, fd, args.int(1))),
        202 => number_of(sockets::accept(thread, fd, args.address(1)?, args.address(2)?, 0)),
        203 => done(sockets::connect(thread, fd, args.address(1)?, args.uint(2))),
        // getsockname, getpeername
        204 => done(sockets::get_own_name(thread, fd, args.address(1)?, args.address(2)?)),
        205 => done(sockets::get_peer_name(thread, fd, args.address(1)?, args.address(2)?)),
        // sendto, recvfrom
        206 => {
            let (data, len, flags) = (args.address(1)?, args.size(2), args.uint(3));
            count(sockets::send(thread, fd, data, len, flags, args.address(4)?, args.uint(5)))
        }
        207 => {
            let (data, len, flags) = (args.address(1)?, args.size(2), args.uint(3));
            count(sockets::receive(thread, fd, data, len, flags, args.address(4)?, args.address(5)?))
        }
        // setsockopt, getsockopt, shutdown
        208 => {
            done(sockets::set_option(thread, fd, args.int(1), args.int(2), args.address(3)?, args.uint(4)))
        }
        209 => done(sockets::get_option(
            thread,
            fd,
            args.int(1),
            args.int(2),
            args.address(3)?,
            args.address(4)?,
        )),
        210 => done(sockets::shut_down(thread, fd, args.uint(1))),
        // sendmsg, recvmsg, accept4, recvmmsg, sendmmsg
        211 => count(sockets::send_message(thread, fd, args.address(1)?, args.uint(2), words)),
        212 => count(sockets::receive_message(thread, fd, args.address(1)?, args.uint(2), words)),
        242 => number_of(sockets::accept(thread, fd, args.address(1)?, args.address(2)?, args.uint(3))),
        243 => {
            let (list, limit, flags) = (args.address(1)?, args.uint(2), args.uint(3));
            count(sockets::receive_messages(thread, fd, list, limit, flags, args.address(4)?, words))
        }
        269 => {
            let (list, limit, flags) = (args.address(1)?, args.uint(2), args.uint(3));
            count(sockets::send_messages(thread, fd, list, limit, flags, words))
        }
        _ => Err(Error(ENOSYS)),
    }
}
