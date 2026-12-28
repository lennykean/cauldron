# A web application in Ruby, as people put it into an image: Sinatra on Puma, with SQLite.
FROM 127.0.0.1:5001/library/ruby:alpine
RUN apk add --no-cache build-base curl && gem install --no-document sinatra puma rackup sqlite3
COPY ruby-web /app
WORKDIR /app
ENV RACK_ENV=production
EXPOSE 9292
CMD ["puma", "--bind", "tcp://0.0.0.0:9292"]
