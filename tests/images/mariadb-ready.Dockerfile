# MariaDB with a database that is already there, so that a test only has to start it.
FROM 127.0.0.1:5001/library/mariadb:latest
# Not in the image's volume, because what is below a volume would not be kept.
RUN mkdir /data && chown mysql /data && \
    mariadb-install-db --user=mysql --datadir=/data --auth-root-authentication-method=normal --skip-test-db >/dev/null
