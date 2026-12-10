# A read replica of the primary, for another region. Same major version as
# the primary, which streaming replication needs.
FROM postgres:17-alpine
COPY replica.sh /usr/local/bin/replica.sh
ENTRYPOINT ["replica.sh"]
