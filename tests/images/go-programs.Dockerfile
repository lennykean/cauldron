# The programs in golang/, compiled as people do it for their own images: static, on Alpine.
FROM 127.0.0.1:5001/library/golang:alpine AS build
COPY golang /src
RUN mkdir /out && cd /src && for program in *.go; do CGO_ENABLED=0 go build -o /out/${program%.go} $program || exit 1; done

FROM 127.0.0.1:5001/library/alpine:latest
COPY --from=build /out /usr/local/bin
