FROM 127.0.0.1:5001/library/eclipse-temurin:25 AS build
COPY java /src
RUN mkdir /classes && cd /src && javac -d /classes *.java

FROM 127.0.0.1:5001/library/eclipse-temurin:25-jre
COPY --from=build /classes /classes
ENV CLASSPATH=/classes
