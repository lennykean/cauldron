# A C compiler of 300 KB that can run its output directly from memory.
FROM 127.0.0.1:5001/library/debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends tcc libc6-dev && rm -rf /var/lib/apt/lists/*
