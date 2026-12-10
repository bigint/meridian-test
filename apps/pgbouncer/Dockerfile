# PgBouncer in front of the primary. It keeps nothing, so it can run on
# every node.
FROM alpine:3.25
RUN apk add --no-cache pgbouncer
COPY start.sh /usr/local/bin/start.sh
USER nobody
EXPOSE 5432
CMD ["start.sh"]
