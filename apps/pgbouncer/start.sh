#!/bin/sh
# Writes PgBouncer's config from the service's variables and starts it.
set -eu

: "${DB_HOST:=postgres.meridian.internal}"
: "${DB_USER:?DB_USER must be set}"
: "${DB_PASSWORD:?DB_PASSWORD must be set}"
: "${DB_NAME:?DB_NAME must be set}"

cat > /tmp/pgbouncer.ini <<INI
[databases]
$DB_NAME = host=$DB_HOST port=5432 dbname=$DB_NAME

[pgbouncer]
listen_addr = *
listen_port = ${PORT:-5432}
auth_type = scram-sha-256
auth_file = /tmp/userlist.txt
admin_users = $DB_USER
pool_mode = transaction
max_client_conn = 1000
default_pool_size = 20
max_prepared_statements = 100
INI

printf '"%s" "%s"\n' "$DB_USER" "$DB_PASSWORD" > /tmp/userlist.txt

exec pgbouncer /tmp/pgbouncer.ini
