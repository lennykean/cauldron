FROM alpine:3.20 AS build
RUN apk add --no-cache gcc musl-dev make
WORKDIR /src
COPY Makefile *.c ./
RUN make && strip squares

FROM scratch
COPY --from=build /src/squares /squares
ENTRYPOINT ["/squares"]
CMD ["5"]
