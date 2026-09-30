#!/usr/bin/env bash
# nest-pg-minidump — hourly custom-format dump of the tables that cannot be
# re-derived from the chain (alert rules/contacts/notifications, entity labels,
# address entities, meta, dex_meta, schema_state and both gap ledgers).
# Seconds to run, well under 50 MB, no measurable I/O; 72 copies retained by
# default (three days at one per hour). Optional companion to backup-postgres.sh
# (storage audit rank 7). Installed as /usr/local/sbin/nest-pg-minidump.
set -uo pipefail
DEST=${NEST_DUMP_DEST:-/var/backups/nest-pg}/mini; CONTAINER=${NEST_PG_CONTAINER:-nest-pg}
DB=${NEST_PG_DB:-nest}; DBUSER=${NEST_PG_USER:-nest}; RETAIN=${NEST_MINIDUMP_RETAIN:-72}
mkdir -p "$DEST"; out="$DEST/${DB}-mini-$(date -u +%FT%H%MZ).dump"
docker exec "$CONTAINER" pg_dump -U "$DBUSER" -d "$DB" -Fc --compress=zstd:3 \
  -t 'alert_*' -t entity_labels -t address_entities -t meta -t dex_meta -t schema_state -t ingest_gaps -t explorer_gaps \
  > "$out.partial" && mv -- "$out.partial" "$out" || { rm -f -- "$out.partial"; echo "nest-pg-minidump FAIL" >&2; exit 1; }
find "$DEST" -maxdepth 1 -name "${DB}-mini-*.dump" -printf '%T@ %p\n' | sort -rn | tail -n +$((RETAIN+1)) | cut -d' ' -f2- | xargs -r rm -f --
