# An image that is hard to get right. The real images contain almost no deletions, for example.
# The tests build it with Docker and compare the result, like the other images.
ARG BASE
FROM ${BASE}

# Deleted files and directories.
RUN mkdir -p /delete/deep/er && touch /delete/keep /delete/gone /delete/deep/er/f
RUN rm -r /delete/gone /delete/deep
RUN mkdir /delete/deep && touch /delete/deep/new

# Directories that were deleted and created again. Docker marks them as opaque.
RUN mkdir -p /opaque/sub /opaque/other && touch /opaque/1 /opaque/sub/2 /opaque/other/3
RUN rm -r /opaque && mkdir -p /opaque/sub && touch /opaque/4 /opaque/sub/5
RUN rm -r /opaque/sub && mkdir -m 700 /opaque/sub

# Things that become something else, and back.
RUN mkdir -p /swap/a /swap/b /swap/c && touch /swap/a/1 /swap/b/2 /swap/c/3 /swap/d
RUN rm -r /swap/* && echo file > /swap/a && ln -s a /swap/b && mkfifo /swap/c && mkdir /swap/d && touch /swap/d/4
RUN rm -r /swap/* && mkdir /swap/a /swap/b && touch /swap/a/5 /swap/b/6 && ln -s /nowhere /swap/d

# Changes to a file's attributes only, and to a directory's.
RUN mkdir -p /change/dir && echo data > /change/file && touch /change/dir/inside
RUN chmod 4711 /change/file && chown 1234:5678 /change/file && chmod 1777 /change/dir
RUN touch -d '2001-02-03 04:05:06' /change/file /change/dir

# Hard links: between directories, then with one name changed, deleted, and added later.
RUN mkdir -p /link/x /link/y && echo one > /link/a && ln /link/a /link/x/b && ln /link/a /link/y/c && ln /link/a /link/d
RUN echo two > /link/new && mv /link/new /link/a
RUN rm /link/x/b && ln /link/y/c /link/e
RUN ln -s /link/a /link/s && ln /link/s /link/t

# Owners, modes and special files.
RUN mkdir /special && cd /special \
 && mkfifo -m 640 pipe && mknod -m 666 null c 1 3 && mknod -m 660 disk b 259 1048575 \
 && touch setuid setgid none huge && chown 3000000000:4000000000 huge \
 && chmod 4755 setuid && chmod 2755 setgid && chmod 0 none && mkdir -m 3777 shared

# Names. The longest allowed name has 255 bytes, and a path can be longer than any tar header.
RUN mkdir /names && cd /names \
 && touch 'with space' "$(printf 'line\nbreak')" -- -dash 'tab	tab' 'ünïcödé' "$(printf 'not-utf8-\377\376')" '#hash' '%41' '"quote"' \
 && long=$(printf 'x%.0s' $(seq 255)) && touch "$long" && mkdir -p "$long/../y" "$long.d" 2>/dev/null; \
    cd /names && half=$(printf 'h%.0s' $(seq 200)) && mkdir -p "$half/$half" && echo deep > "$half/$half/file" \
 && ln "$half/$half/file" hard && ln -s "$half/$half/file" soft && ln -s "$(printf 'ü%.0s' $(seq 90))" wide

# Sizes around the 512-byte blocks of a tar file, and one that spans many reads.
RUN mkdir /sizes && cd /sizes && for size in 0 1 511 512 513 1023 1024 1025 65535 65537 3000001; do head -c $size /dev/urandom > $size; done

# A file whose name looks like a deletion, but is in the middle of a name.
RUN touch /names/a.wh.b

# Random changes. Every layer creates, deletes, moves and links things with few different names, so
# that later layers often hit what earlier ones left behind.
COPY random.sh /
RUN sh /random.sh 1
RUN sh /random.sh 2
RUN sh /random.sh 3
RUN sh /random.sh 4
RUN sh /random.sh 5
RUN sh /random.sh 6
RUN sh /random.sh 7
RUN sh /random.sh 8
RUN sh /random.sh 9
RUN sh /random.sh 10
RUN sh /random.sh 11
RUN sh /random.sh 12
RUN sh /random.sh 13
RUN sh /random.sh 14
RUN sh /random.sh 15
RUN sh /random.sh 16
RUN sh /random.sh 17
RUN sh /random.sh 18
RUN sh /random.sh 19
RUN sh /random.sh 20
RUN sh /random.sh 21
RUN sh /random.sh 22
RUN sh /random.sh 23
RUN sh /random.sh 24
RUN sh /random.sh 25
