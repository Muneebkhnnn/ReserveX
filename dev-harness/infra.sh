#!/bin/bash
# Installs and starts Postgres + Redis in a sandbox (Ubuntu) and creates the test role / databases.
apt-get install -y postgresql redis-server >/tmp/apt.log 2>&1 || { apt-get update >/dev/null 2>&1; apt-get install -y postgresql redis-server >/tmp/apt.log 2>&1; }
pg_ctlcluster 16 main start 2>/dev/null || true
redis-server --daemonize yes >/dev/null
sleep 3
su postgres -c "psql -tAc \"select 1 from pg_roles where rolname='rx'\"" | grep -q 1 || su postgres -c "psql -c \"CREATE USER rx WITH SUPERUSER PASSWORD 'rx'\""
for d in auth_test inv_test ord_test; do
  su postgres -c "psql -tAc \"select 1 from pg_database where datname='$d'\"" | grep -q 1 || su postgres -c "createdb -O rx $d"
done
echo "postgres: $(pg_lsclusters | tail -1)"; redis-cli ping
