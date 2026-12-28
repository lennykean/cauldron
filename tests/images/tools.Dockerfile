# Programs that people often add to an image.
FROM 127.0.0.1:5001/library/alpine:latest
RUN apk add --no-cache bash curl htop jq less lua5.4 nano ncurses openssh openssl procps-ng rsync sqlite tmux tree util-linux-misc vim xz zip zstd
