# The Linux Test Project: its tests for system calls, and the POSIX conformance tests.
# See README.md for what is in the image, and src/ltp.ts for how it is used.
FROM 127.0.0.1:5001/library/debian:stable-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    bison flex gcc libacl1-dev libaio-dev libc6-dev libcap-dev linux-libc-dev make pkg-config xz-utils
ADD --checksum=sha256:b9837481134fa6eabce91c2fba57d96695f81360468f83e11e6982584ad4d29d \
    https://github.com/linux-test-project/ltp/releases/download/20260930/ltp-full-20260930.tar.xz /ltp.tar.xz
WORKDIR /src
# Files are aligned for pages of 4 KB. With 64 KB, the usual value on arm64, each test
# would be 6 times as large.
RUN tar -xJf /ltp.tar.xz --strip-components=1 && \
    ./configure --prefix=/opt/ltp --without-numa --without-tirpc --with-open-posix-testsuite \
      CFLAGS=-fPIC LDFLAGS='-Wl,-z,max-page-size=4096 -Wl,--as-needed'
# LTP links its library into each test. A shared one makes the image much smaller, and our
# machine has to translate it only once. The tests use it because it is next to the other.
RUN make -j3 lib-all libs-all DEBUG_CFLAGS= && \
    gcc -shared -o lib/libltp.so -Wl,-soname,libltp.so -Wl,-z,max-page-size=4096 \
      -Wl,--whole-archive lib/libltp.a -Wl,--no-whole-archive
RUN set -eu; for part in lib kernel/syscalls kernel/ipc kernel/pty kernel/sched kernel/mem kernel/fs \
      kernel/io/writetest kernel/security misc/math; do \
      make -j3 -C testcases/$part all DEBUG_CFLAGS= && make -C testcases/$part install DESTDIR=/out DEBUG_CFLAGS=; \
    done
RUN cd testcases/open_posix_testsuite && make generate-makefiles && make -C lib all && \
    find conformance/interfaces conformance/behavior functional -name Makefile -printf '%h\n' | \
      xargs -P3 -I{} sh -c 'grep -q run-test {}/Makefile || exit 0; make -s -C {} all'
COPY collect.sh kernel-config run.c /own/
RUN sh /own/collect.sh

FROM 127.0.0.1:5001/library/alpine:latest
# For fs_racer and rwtest
RUN apk add --no-cache bash
COPY --from=build /image /
# KCONFIG_PATH: see kernel-config. LTP_RUNTIME_MUL: tests that try something again and again
# for minutes only do it for some seconds.
ENV PATH=/opt/ltp/testcases/bin:/usr/sbin:/usr/bin:/sbin:/bin LTPROOT=/opt/ltp TMPDIR=/tmp \
    KCONFIG_PATH=/opt/ltp/kernel-config LTP_COLORIZE_OUTPUT=n LTP_RUNTIME_MUL=0.05
WORKDIR /tmp
ENTRYPOINT []
CMD ["/opt/ltp/run", "getpid01"]
