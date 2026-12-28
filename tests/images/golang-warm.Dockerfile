# Go with a filled build cache. Without one, the first program takes a minute, because the
# whole standard library gets compiled.
FROM 127.0.0.1:5001/library/golang:alpine
COPY golang /warm
RUN cd /warm && for program in *.go; do go build -o /dev/null $program || exit 1; done && \
    cd adder && go build -o /dev/null ./cmd && (go vet ./...; go test ./...; true) && rm -r /warm
