FROM 127.0.0.1:5001/library/alpine:latest AS build
RUN apk add --no-cache openjdk21-jdk
COPY java /src
RUN mkdir /classes && cd /src && javac -d /classes *.java

FROM 127.0.0.1:5001/library/alpine:latest
RUN apk add --no-cache openjdk21-jre-headless
COPY --from=build /classes /classes
ENV CLASSPATH=/classes
