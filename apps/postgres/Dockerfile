# The primary. Its own pg_hba.conf lets the replicas, in other regions,
# stream from it over the private network.
FROM postgres:17-alpine
COPY pg_hba.conf /etc/postgresql/pg_hba.conf
# wal_keep_size keeps enough WAL for a replica that was away for a while to
# catch up instead of starting over.
CMD ["postgres", "-c", "hba_file=/etc/postgresql/pg_hba.conf", "-c", "wal_keep_size=1GB"]
