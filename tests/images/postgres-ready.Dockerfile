# Postgres with a database that is already there, so that a test only has to start it.
FROM 127.0.0.1:5001/library/postgres:17-alpine
# Not in the image's volume, because what is below a volume would not be kept.
ENV PGDATA=/data
RUN mkdir /data && chown postgres /data && gosu postgres initdb --auth=trust --username=postgres && \
    echo "logging_collector = off" >> /data/postgresql.conf
