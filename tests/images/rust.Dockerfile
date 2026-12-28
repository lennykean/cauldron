# Programs in Rust, linked statically, and nothing else.
FROM 127.0.0.1:5001/library/alpine:latest AS build
RUN apk add --no-cache rust
COPY rust /src
RUN mkdir /out && cd /src && for program in *.rs; do rustc --edition 2021 -O -C target-feature=+crt-static -o /out/${program%.rs} $program || exit 1; done

FROM scratch
COPY --from=build /out /
