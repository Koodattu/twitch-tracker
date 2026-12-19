#!/bin/sh
# Pipe to the PostgreSQL 16 container. Each invocation performs at most one
# maintenance operation. Stop the packing command first, keep ingestion online.
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }
[ "${1:-}" = "${POSTGRES_DB:?}" ] || fail 'Pass the exact application database name'
action=${2:-inspect}
sql() {
  psql -X -qAt -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:?}" -d "$POSTGRES_DB" "$@"
}
available() {
  df -Pk "$PGDATA" | awk 'NR==2 {print $4}'
}
[ "$(sql -c 'show data_directory')" = "${PGDATA:?}" ] || fail 'Check PostgreSQL data mount'
[ "$(sql -c "select count(*) from pg_database where datname=current_database() and dattablespace=(select oid from pg_tablespace where spcname='pg_default')")" = 1 ] || fail 'Expected default tablespace'
[ -z "$(sql -c 'show temp_tablespaces')" ] || fail 'Check temporary tablespace capacity separately'
[ "$(sql -c "select count(*) from pg_class where reltablespace<>0 and relname like 'chat_%'")" = 0 ] || fail 'Expected chat on the data volume'

# Require a single data volume. Reserve space for WAL, ongoing writes and
# temporary files in addition to a conservative replacement estimate.
require_room() {
  free=$(available)
  need=$(( $1 + $2 + 1310720 ))
  echo "free_KiB=$free required_KiB=$need"
  [ "$free" -ge "$need" ] || fail 'Insufficient space. Leave packing disabled and inspect capacity.'
}

sql <<'SQL'
SELECT current_database(),enabled,scheduled,revision,pg_database_size(current_database()) FROM chat_archive_control;
SELECT indexrelname,pg_relation_size(indexrelid) FROM pg_stat_user_indexes
WHERE relname='chat_message_records' ORDER BY 2 DESC;
SELECT sum(size) AS wal_bytes FROM pg_ls_waldir();
SQL
echo "free_KiB=$(available)"
[ "$action" != inspect ] || exit 0
[ "$(sql -c 'select count(*) from pg_replication_slots where restart_lsn is not null')" = 0 ] || fail 'Budget retained WAL separately'
[ "$(sql -c "select count(*) from pg_index where indrelid in ('chat_message_records'::regclass,
  'chat_archive_entries'::regclass,'chat_archive_blocks'::regclass) and not (indisvalid and indisready and indislive)")" = 0 ] || fail 'Inspect interrupted index builds first'
if [ "$action" = check-pack ]; then
  # 2.5 GiB minimum before another 100 x 2048 messages. Inspect the
  # measured delta after every stage and plan index work well in advance.
  require_room 1310720 0
  exit 0
fi
[ "${3:-}" = --apply ] || fail 'Pass --apply for maintenance'
[ "$(sql -c 'select not enabled from chat_archive_control where singleton')" = t ] || fail 'Disable packing first'

case "$action" in
  chat_messages_pkey|chat_messages_stream_received_idx|chat_messages_chatter_received_idx|chat_messages_received_idx|chat_messages_channel_idx)
    # Temporary sort space is capped per backend. Disable parallel maintenance
    # to keep a single budget and avoid depending on a large shared memory mount.
    size=$(sql -c "select pg_relation_size(indexrelid)/1024 from pg_stat_user_indexes
      where relname='chat_message_records' and indexrelname='$action'")
    [ -n "$size" ] || fail 'Missing live index'
    require_room "$size" 1048576
    sql <<SQL
SET lock_timeout='5s';
SET statement_timeout='20min';
SET max_parallel_maintenance_workers=0;
SET maintenance_work_mem='48MB';
SET temp_file_limit='1GB';
REINDEX INDEX CONCURRENTLY public.$action;
SQL
    ;;
  vacuum)
    require_room 0 0
    sql <<'SQL'
SET lock_timeout='5s';
SET statement_timeout='30min';
SET maintenance_work_mem='48MB';
VACUUM (ANALYZE, INDEX_CLEANUP ON, PARALLEL 0, TRUNCATE FALSE) public.chat_message_records;
ANALYZE public.chat_archive_entries;
ANALYZE public.chat_archive_blocks;
SQL
    ;;
  rewrite)
    # Estimate from actual remaining rows, not planner statistics. Include
    # page overhead, existing indexes and any out-of-line storage.
    size=$(sql -c "select ceil((coalesce(sum(pg_column_size(c)+12),0)*1.12+
      pg_indexes_size('chat_message_records')+pg_table_size('chat_message_records')-
      pg_relation_size('chat_message_records'))/1024)::bigint from chat_message_records c")
    require_room "$size" 524288
    sql <<'SQL'
SET lock_timeout='2s';
SET statement_timeout='90s';
SET max_parallel_maintenance_workers=0;
SET maintenance_work_mem='48MB';
SET temp_file_limit='512MB';
VACUUM (FULL, ANALYZE) public.chat_message_records;
SQL
    ;;
  *) fail 'Unknown maintenance action' ;;
esac
echo "remaining_KiB=$(available)"
