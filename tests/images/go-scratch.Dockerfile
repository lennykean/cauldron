# An image with nothing but a program: no shell, no libraries, no /etc/passwd.
FROM 127.0.0.1:5001/library/golang:alpine AS build
COPY golang /src
RUN mkdir -p /out/tmp && cd /src && for program in hello web panics; do CGO_ENABLED=0 go build -trimpath -ldflags '-s -w' -o /out/$program $program.go || exit 1; done

FROM scratch
COPY --from=build /out /
ENTRYPOINT ["/hello"]
