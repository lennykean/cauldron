FROM 127.0.0.1:5001/library/alpine:latest
RUN apk add --no-cache strace gdb lldb gcc musl-dev
COPY debuggers/c /src
RUN gcc -g -O0 -pthread -o /usr/bin/points /src/points.c
WORKDIR /src
