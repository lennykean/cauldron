# The image traefik/whoami has only the server, so that nobody in it could ask.
FROM 127.0.0.1:5001/library/alpine:latest
COPY --from=127.0.0.1:5001/traefik/whoami:latest /whoami /usr/local/bin/whoami
