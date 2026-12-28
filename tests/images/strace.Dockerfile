# The real strace, with its libraries and its own loader, so that it runs in every image.
# ../src/calls.ts takes the folder /strace out of this image.
FROM 127.0.0.1:5001/library/alpine:latest
RUN apk add --no-cache strace && mkdir -p /strace/lib && cp /usr/bin/strace /strace/ && cp -L /lib/ld-musl-*.so.1 /strace/ld.so && \
    for library in $(ldd /usr/bin/strace | awk '/=>/ { print $3 }' | sort -u); do cp -L $library /strace/lib/; done
