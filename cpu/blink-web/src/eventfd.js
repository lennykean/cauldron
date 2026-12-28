// eventfd() for Emscripten's file system, which has epoll but not this. Node's
// event loop needs it. A real kernel would provide it instead.
addToLibrary({
  cauldron_eventfd__deps: ['$FS'],
  cauldron_eventfd__proxy: 'sync',
  cauldron_eventfd: (initial, nonblock) => {
    const pollIn = 1, pollOut = 4, again = 6, invalid = 28;
    let count = BigInt(initial >>> 0);
    const node = new FS.FSNode(0, '', 0, 0);
    const stream = FS.createStream({
      node,
      seekable: false,
      flags: 2 | nonblock,
      stream_ops: {
        poll: () => (count ? pollIn : 0) | pollOut,
        read(_, buffer, offset, length) {
          if (length < 8) throw new FS.ErrnoError(invalid);
          if (!count) throw new FS.ErrnoError(again);
          for (let i = 0; i < 8; i++) buffer[offset + i] = Number((count >> BigInt(8 * i)) & 255n);
          count = 0n;
          return 8;
        },
        write(_, buffer, offset, length) {
          if (length < 8) throw new FS.ErrnoError(invalid);
          for (let i = 0; i < 8; i++) count += BigInt(buffer[offset + i] & 255) << BigInt(8 * i);
          node.notifyListeners(pollIn);
          return length;
        },
        dup() {},
        close() {},
      },
    });
    return stream.fd;
  },
});
