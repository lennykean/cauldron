# Everything needed to build the kernel, the C library and the programs. Nothing
# is installed on the PC itself.
FROM rust:1.100.1-slim-trixie

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      clang lld llvm libclang-rt-19-dev-wasm32 wabt binaryen \
      make patch bzip2 \
 && rm -rf /var/lib/apt/lists/*

# Shared memory needs a `core` library that was built with atomics, so the
# kernel builds its own copy from source (rust-src).
RUN rustup component add rust-src rustfmt clippy \
 && rustup target add wasm32-unknown-unknown
