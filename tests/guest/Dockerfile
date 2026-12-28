# The compilers for the guest programs, and the images that the programs run in.
# See src/guest.ts for how it is used. The compilers all run natively on arm64, because
# an emulated compiler for amd64 takes ten times as long.

FROM --platform=linux/arm64 127.0.0.1:5001/library/alpine:latest AS musl-arm64
RUN apk add --no-cache gcc musl-dev linux-headers

FROM --platform=linux/arm64 127.0.0.1:5001/library/debian:stable-slim AS glibc-arm64
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev

FROM --platform=linux/arm64 127.0.0.1:5001/library/debian:stable-slim AS glibc-amd64
RUN apt-get update && apt-get install -y --no-install-recommends gcc-x86-64-linux-gnu libc6-dev-amd64-cross
RUN ln -s x86_64-linux-gnu-gcc /usr/bin/gcc

# musl for amd64 is the one of Alpine, with the compiler of Debian. The settings for that
# come from musl's own script for the same purpose, musl-gcc.
FROM --platform=linux/amd64 127.0.0.1:5001/library/alpine:latest AS musl-files
RUN apk add --no-cache musl-dev linux-headers
FROM glibc-amd64 AS musl-amd64
COPY --from=musl-files /usr/include /musl/include
COPY --from=musl-files /usr/lib/libc.a /usr/lib/libc.so /usr/lib/libm.a /usr/lib/libpthread.a /usr/lib/librt.a \
    /usr/lib/crt1.o /usr/lib/Scrt1.o /usr/lib/rcrt1.o /usr/lib/crti.o /usr/lib/crtn.o /musl/lib/
COPY <<'SPECS' /musl/specs
%rename cpp_options old_cpp_options

*cpp_options:
-nostdinc -isystem /musl/include -isystem include%s %(old_cpp_options)

*cc1:
%(cc1_cpu) -nostdinc -isystem /musl/include -isystem include%s

*link_libgcc:
-L/musl/lib -L .%s

*libgcc:
libgcc.a%s %:if-exists(libgcc_eh.a%s)

*startfile:
%{static:/musl/lib/crt1.o; :/musl/lib/Scrt1.o} /musl/lib/crti.o %{static:crtbeginT.o%s; :crtbeginS.o%s}

*endfile:
%{static:crtend.o%s; :crtendS.o%s} /musl/lib/crtn.o

*link:
%{static:-static -no-pie; :-pie -dynamic-linker /lib/ld-musl-x86_64.so.1} -nostdlib --eh-frame-hdr -z relro -z now

*esp_link:


*esp_options:


*esp_cpp_options:


SPECS
RUN rm /usr/bin/gcc && printf '#!/bin/sh\nexec x86_64-linux-gnu-gcc "$@" -specs /musl/specs\n' > /usr/bin/gcc && chmod 755 /usr/bin/gcc

# Alpine, with what programs for glibc need, at the same places as in Debian.
FROM 127.0.0.1:5001/library/debian:stable-slim AS glibc-files
RUN set -eu; loader=$(ls /lib/ld-linux-*.so.* /lib64/ld-linux-*.so.* 2>/dev/null | head -1); triple=$(basename $(dirname $(ls /usr/lib/*/libc.so.6))); \
    mkdir -p /out/lib; cp -L $loader /out/loader; echo $loader > /out/loader-path; echo $triple > /out/triple; \
    for name in libc.so.6 libm.so.6 libgcc_s.so.1 libpthread.so.0 librt.so.1 libdl.so.2 libutil.so.1; do \
      cp -L /usr/lib/$triple/$name /out/lib/; done
FROM 127.0.0.1:5001/library/alpine:latest AS run
COPY --from=glibc-files /out /out
RUN set -eu; triple=$(cat /out/triple); loader=$(cat /out/loader-path); \
    mkdir -p $(dirname $loader) /lib/$triple /t; mv /out/loader $loader; mv /out/lib/* /lib/$triple/; rm -r /out; \
    adduser -D -u 1000 user; addgroup -g 2000 more; addgroup user more

# The name that tests/pair.ts and kernel/test/net/run.ts use. They only compile for arm64.
FROM musl-arm64 AS musl
