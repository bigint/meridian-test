#!/bin/sh
# The first start copies the primary with pg_basebackup into the volume;
# every start after that streams on from where it left off.
set -eu

: "${PRIMARY_HOST:=postgres.meridian.internal}"
: "${POSTGRES_USER:?POSTGRES_USER must be set}"
: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD must be set}"

mkdir -p "$PGDATA"
chown postgres:postgres "$PGDATA"
chmod 700 "$PGDATA"

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  # -R writes standby.signal and primary_conninfo, password and all.
  until gosu postgres pg_basebackup -R -X stream -D "$PGDATA" \
    -d "host=$PRIMARY_HOST port=5432 user=$POSTGRES_USER password=$POSTGRES_PASSWORD"; do
    echo "copying the primary at $PRIMARY_HOST failed, trying again in 5 s"
    find "$PGDATA" -mindepth 1 -delete
    sleep 5
  done
fi

# cluster_name tells the api which node this replica is on.
exec gosu postgres postgres -c cluster_name="${MERIDIAN_NODE_NAME:-replica}"
