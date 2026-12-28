# The Rust toolchain for cauldron-bridge, with a cross-compiler for Windows.
# The environment variable CAULDRON_MIRROR can name a copy of Docker Hub, which limits downloads.
ARG CAULDRON_MIRROR=docker.io
FROM $CAULDRON_MIRROR/library/rust:1-slim-trixie
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64 \
 && rm -rf /var/lib/apt/lists/*
RUN rustup target add x86_64-pc-windows-gnu \
 && rustup component add clippy rustfmt
WORKDIR /src
