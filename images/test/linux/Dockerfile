# A Linux in which our files are mounted through FUSE, together with standard test programs.
# `npm run linux` uses it. It gets /dev/fuse and the right to mount, but not --privileged.
ARG MIRROR
FROM ${MIRROR}/library/rust:1.100.1-slim-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates autoconf automake make perl fuse3 procps \
 && rm -rf /var/lib/apt/lists/*

# https://github.com/pjd/pjdfstest checks that a file system follows the rules of POSIX.
ARG PJDFSTEST=85a8aea9e685999ef0540392fd80535f873d7ff7
ARG PJDFSTEST_SHA256=2005cdd83b76204177cf136792b1f2058a7418b4fc5b203f51274a698547d754
RUN curl -fsSL -o /tmp/pjdfstest.tar.gz "https://github.com/pjd/pjdfstest/archive/${PJDFSTEST}.tar.gz" \
 && echo "${PJDFSTEST_SHA256}  /tmp/pjdfstest.tar.gz" | sha256sum -c - \
 && mkdir /pjdfstest && tar -xzf /tmp/pjdfstest.tar.gz -C /pjdfstest --strip-components=1 \
 && rm /tmp/pjdfstest.tar.gz \
 && cd /pjdfstest && autoreconf -ifs && ./configure && make pjdfstest

# https://github.com/asomers/fsx-rs reads, writes and cuts files at random, and checks every byte.
RUN cargo install --locked --root /usr/local fsx@0.3.2 \
 && rm -rf /usr/local/cargo/registry
