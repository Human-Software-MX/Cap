#!/usr/bin/env bash
# Prepara una base de Cap creada con db:push para recibir las migraciones del
# upstream. Probado contra una copia de producción antes de usarse en ella.
#
#   preparar-base.sh <contenedor-mysql> <ruta-del-repo>
#
# Tres cosas que la base necesita y las migraciones no resuelven solas:
#
#  1. Colación pareja. Las tablas viejas quedaron en utf8mb4_0900_ai_ci y las
#     que crean las migraciones nacen en utf8mb4_unicode_ci; una llave foránea
#     entre columnas con colación distinta es un error de MySQL.
#  2. Dos migraciones del upstream (0035_agent_api y 0036_premium_master_chief)
#     que drizzle salta en silencio, porque la migración propia de la casa
#     tiene fecha posterior y drizzle avanza por fecha. Sólo crean tablas.
#  3. La migración propia de enlaces rastreados, renumerada a 0077: sus tablas
#     ya existen aquí, así que se registra sin ejecutarla.
set -euo pipefail

MYSQL_CONTAINER=${1:?contenedor de mysql}
REPO=${2:?ruta del repo}
MIGRATIONS="$REPO/packages/database/migrations"

sql() { sudo docker exec -i "$MYSQL_CONTAINER" sh -c 'mysql -ucap -p"$MYSQL_PASSWORD" cap' 2>/dev/null; }
sql_q() { echo "$1" | sql; }

echo "== 1. colación pareja =="
antes=$(echo 'select count(distinct collation_name) from information_schema.columns where table_schema="cap" and collation_name is not null;' | sql | tail -1)
{
  echo "SET FOREIGN_KEY_CHECKS=0;"
  echo 'select concat("ALTER TABLE `", table_name, "` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;") from information_schema.tables where table_schema="cap" and table_type="BASE TABLE";' \
    | sudo docker exec -i "$MYSQL_CONTAINER" sh -c 'mysql -ucap -p"$MYSQL_PASSWORD" cap -N -B' 2>/dev/null
  echo "SET FOREIGN_KEY_CHECKS=1;"
} | sql
despues=$(echo 'select count(distinct collation_name) from information_schema.columns where table_schema="cap" and collation_name is not null;' | sql | tail -1)
echo "   colaciones distintas: $antes -> $despues"

registrar() { # tag when  -> registra la migración como aplicada
  local tag=$1 when=$2
  local hash
  hash=$(sudo sha256sum "$MIGRATIONS/${tag}.sql" | cut -d" " -f1)
  if [ "$(echo "select count(*) from __drizzle_migrations where hash='${hash}';" | sql | tail -1)" = "0" ]; then
    sql_q "insert into __drizzle_migrations (hash, created_at) values ('${hash}', ${when});"
    echo "   registrada: ${tag}"
  else
    echo "   ya estaba: ${tag}"
  fi
}

echo "== 2. las dos migraciones que drizzle salta =="
for par in "0035_agent_api:1784393810560" "0036_premium_master_chief:1784402487715"; do
  tag=${par%%:*}; when=${par##*:}
  if [ "$(echo "show tables like 'agent_api_operations';" | sql | wc -l)" -gt 0 ] && [ "$tag" = "0036_premium_master_chief" ]; then
    registrar "$tag" "$when"
  else
    sudo sed 's/--> statement-breakpoint//g' "$MIGRATIONS/${tag}.sql" | sql || true
    registrar "$tag" "$when"
  fi
done

echo "== 3. enlaces rastreados: ya existen aquí, sólo se registra =="
if [ "$(echo "show tables like 'video_share_links';" | sql | wc -l)" -gt 0 ]; then
  registrar "0077_tracked_share_links" "$(sudo python3 -c "
import json
j = json.load(open('$MIGRATIONS/meta/_journal.json'))
print(next(e['when'] for e in j['entries'] if e['tag'] == '0077_tracked_share_links'))")"
else
  echo "   no existen: las creará la migración al arrancar"
fi

echo "== listo: $(echo 'select count(*) from __drizzle_migrations;' | sql | tail -1) migraciones registradas =="
