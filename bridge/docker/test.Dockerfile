# An ordinary Debian with the tools that the tests use.
# The environment variable CAULDRON_MIRROR can name a copy of Docker Hub, which limits downloads.
ARG CAULDRON_MIRROR=docker.io
FROM $CAULDRON_MIRROR/library/debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    bind9-dnsutils ca-certificates curl iproute2 iputils-ping netcat-openbsd nginx-light \
 && rm -rf /var/lib/apt/lists/*
