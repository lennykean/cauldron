# Go with Delve, and a server that somebody debugs. Its libraries are compiled already.
FROM 127.0.0.1:5001/library/golang:alpine
RUN apk add --no-cache delve
ENV GOTOOLCHAIN=local GOFLAGS=-buildvcs=false
COPY debuggers/client /client
COPY debuggers/server /server
RUN cd /client && go build -o /usr/bin/client main.go && cd /server && go vet . && go test . && \
    go build -gcflags='all=-N -l' -o /usr/bin/server . && go test -c -gcflags='all=-N -l' -o /dev/null .
WORKDIR /server
