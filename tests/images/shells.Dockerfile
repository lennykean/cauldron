# Shells and programs with windows, for the sessions in `screens/`.
FROM 127.0.0.1:5001/library/alpine:latest
RUN apk add --no-cache fish fzf mc ncdu screen zsh
