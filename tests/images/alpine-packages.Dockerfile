# Packages as files, to install them without the internet.
FROM 127.0.0.1:5001/library/alpine:latest
RUN mkdir /packages && apk fetch --update-cache --recursive --output /packages jq
