# Indexed chat history

Release 0037 keeps all structured messages in PostgreSQL. `chat_history` is the
read interface, including for reports and exports. `chat_messages` is the existing
writable live view. Update external SQL consumers before packing. Only default
IRC PRIVMSG records older than UTC midnight minus 31 days with neither raw
link qualify. [Wire retention](chat-wire-retention.md) continues independently.
Missing or exceptional records stay live. The archive stores native searchable
fields, a unique ID, user and block indexes, time BRIN indexes and up to 256
pairs of badge/emote values per channel and stream block.

The release installs disabled. No data move belongs in the deployment timer.
Use a coordinated maintenance window. Keep this release serving all reads and
writes from the first transfer through any reversal. Old binaries see only the
live subset. Ensure previous images, SQL clients and jobs are drained.

## Preflight and independent index change

Use the project's normal immutable release environment and Compose project.
Check the database name, image revision, worker health and ingestion lag.
Protect a fresh validated recovery dump from rotation and restore it to a
separate PostgreSQL 16 target. Include later accepted writes and privacy
requests in the recovery plan. Do not copy a second dump onto a nearly full
root volume. Follow [production deployment](production-deploy.md) for image
builds, migration, service health and backup validation.

```sh
set -eu
umask 077
dc() { docker compose --env-file .env.production "$@"; }
dbsql() { dc exec -T postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; }
space() { dc exec -T postgres df -Pk /var/lib/postgresql/data; df -Pk .; }
archive() { dc run --rm --no-deps -T migrate node dist/chat-archive.js --database twitch_tracker "$@"; }
space
dbsql <<'SQL'
SELECT current_database(),pg_database_size(current_database()),pg_total_relation_size('chat_message_records');
SELECT indexrelname,idx_scan,pg_relation_size(indexrelid) FROM pg_stat_user_indexes WHERE relname='chat_message_records';
SELECT count(*) FROM community_map_state WHERE id='current';
SQL
```

Require one current privacy coordination row. Verify no independent client
needs ordered per-channel queries. Run the separate online change with enough
room for a new index, build spill and WAL. It works before any packing and
leaves ordered stream, user and global live reads intact. In the local control
the replacement took 0.99 MB versus 4.47 MB for 140,856 records. Budget at
least 2 GiB free before this step and check the actual size afterwards.

```sh
dbsql < packages/db/online-migrations/0037_chat_channel_index.sql
space
```

If interrupted, inspect `pg_index.indisvalid` and `indisready`. Drop only an
invalid replacement with `DROP INDEX CONCURRENTLY public.chat_messages_channel_idx`
while the old index is still valid, then rerun the file. To reverse this change
create `chat_messages_channel_received_idx` concurrently on
`chat_message_records(broadcaster_user_id,received_at)`, check validity, then
drop the narrow index concurrently. The code works with either index.

## Deploy and canary

Use the normal release process once. The equivalent commands for already built
images with PostgreSQL running are below. Skip migration if already applied.

```sh
dc run --rm --no-deps -T migrate
dc up -d --no-deps api worker
dc ps
archive --action status
archive --action verify
```

Confirm both control flags are false. Verify API health, worker heartbeats,
private message pagination, moderation and community rebuilds. For an exact
before/after comparison use a restored copy or pause **all** chat writes,
including expiry, imports, moderation and privacy changes, at the same fence.
A live unfenced comparison can legitimately differ. Preserve the two aggregate
JSON files in a private directory. The hash includes the raw links, timestamps,
classification and moderation state. Do not pause Twitch collection for a long
hash or rewrite without accounting for the resulting collection gap.

```sh
fingerprint() { dc run --rm --no-deps -T migrate node dist/verify-storage.js --database twitch_tracker --chat-only; }
# On a fenced rehearsal target only.
evidence=$(mktemp -d)
BEFORE=$evidence/before.json
AFTER=$evidence/after.json
fingerprint > "$BEFORE"
archive --action enable --apply
archive --action pack --apply --batches 1
archive --action verify
fingerprint > "$AFTER"
node -e 'const fs=require("node:fs"),read=p=>JSON.parse(fs.readFileSync(p)).fingerprints.chat_messages; require("node:assert/strict").deepEqual(read(process.argv[1]),read(process.argv[2]))' "$BEFORE" "$AFTER"
space
```

Keep the aggregate files private. Use a host with Node installed for comparison. On a running service perform the same one-batch canary
without the two unfenced hashes. Each transaction compares every reconstructed
physical field with its source before deleting the live copy and checks row
counts. Verification independently checks cross-store collisions and all slot
positions. Stop on any mismatch. An interrupted connection rolls back the
current transaction. Previously committed batches remain readable. Check
status and verify before resuming the same command.

## Capacity and bounded backfill

Use the attached PostgreSQL data filesystem throughout. Leave the root disk
for backups, images and normal operations. Neither a custom tablespace nor a
special Compose override is required. A restart during a batch, concurrent
index build or rewrite always needs the ordinary persistent PostgreSQL volume.

From the same release shell define the guarded maintenance command.

```sh
maintain() {
  dc exec -T postgres sh -s -- twitch_tracker "$@" < infra/postgres/chat-reclaim.sh
}
maintain inspect
dbsql <<'SQL'
SHOW max_wal_size;
SHOW archive_mode;
SHOW wal_keep_size;
SELECT count(*) AS slots FROM pg_replication_slots;
SELECT count(*) AS old_snapshots FROM pg_stat_activity WHERE backend_xmin IS NOT NULL AND xact_start < now()-interval '2 minutes';
SELECT relname,n_live_tup,n_dead_tup FROM pg_stat_user_tables WHERE relname LIKE 'chat_%';
SELECT relname FROM pg_class WHERE relname LIKE 'chat_%' AND reltablespace<>0;
SQL
```

Check the actual mount and image. The script runs as the application's
PostgreSQL owner and needs catalog and WAL listing permissions plus permission
to set session resource limits. Require default storage for chat, temp and WAL,
no stale snapshots, no retained replication WAL and an independent recovery
copy. Keep the backup job from overlapping this work. Do not change global
PostgreSQL settings. [WAL limits are soft](https://www.postgresql.org/docs/16/runtime-config-wal.html).
During every operation monitor `space` independently. If WAL accumulates or
the data volume approaches 1.25 GiB free, stop launching batches and cancel
only the identified maintenance statement. Allow for rollback and cleanup.

For planning, 16.3 million eligible records at 260–330 bytes each add
3.95–5.01 GiB. Normal vacuum makes space reusable but often leaves files
allocated. The older 6.13 GiB of free space cannot fund that plus a live
rewrite and WAL all at once. Rebuild the live indexes **one at a time** to
return working space between stages. Stop earlier and add capacity if the
actual sizes exceed the gates. Never count future reclaimed bytes as free.

```sh
archive --action enable --apply
# One stage of at most 204,800 messages. Inspect the delta before repeating.
maintain check-pack
archive --action pack --apply --batches 100
maintain inspect
space
```

The check requires 2.5 GiB free. Review measured archive bytes per message,
WAL growth, worker lag, database latency and vacuum progress after each
stage. Do not advance to the next stage if the predicted free space after
it would preclude the next index build. Each transfer locks live chat writes
while readers continue. Pause on contention or repeated timeouts. Manual and
scheduled transfers serialize. A periodic worker cannot start transfers in
manual mode.

### Reclaim index space

Pause after about 10 million moves, sooner if needed. If a normal autovacuum
is in progress, let it finish before maintenance. Run the following separately,
checking disk before and after each. Each index requires its current size
plus 1 GiB of sort allowance and 1.25 GiB of operating reserve. Choose the
smaller high-bloat indexes first if necessary. Leave the partial raw index in
place because all its references remain live.

```sh
archive --action disable --apply
maintain vacuum --apply
maintain chat_messages_pkey --apply
maintain chat_messages_chatter_received_idx --apply
maintain chat_messages_stream_received_idx --apply
maintain inspect
```

These are [concurrent rebuilds](https://www.postgresql.org/docs/16/sql-reindex.html).
Ingestion and moderation stay on. If interrupted, inspect the index names,
validity and constraint owners before retrying.

```sh
dbsql <<'SQL'
SELECT i.indexrelid::regclass,i.indisvalid,i.indisready,i.indislive,c.conname
FROM pg_index i LEFT JOIN pg_constraint c ON c.conindid=i.indexrelid
WHERE i.indrelid='chat_message_records'::regclass;
SQL
```

Follow PostgreSQL's recovery procedure for invalid `_ccnew` or `_ccold`
remnants. Confirm that the valid index supports the expected constraint.
Remove only an identified invalid unowned remnant with DROP INDEX CONCURRENTLY.
Never remove a live or constraint-owned key. A failed operation does not
authorize a new automatic deployment.

Resume manual packing in checked stages. After a batch returns zero, disable
packing again, vacuum, verify, then rebuild the remaining oversized indexes.
Recheck free space after each command. Repeat previously rebuilt indexes if
necessary for the final estimate.

```sh
archive --action disable --apply
maintain vacuum --apply
archive --action verify
maintain chat_messages_received_idx --apply
maintain chat_messages_channel_idx --apply
maintain chat_messages_pkey --apply
maintain chat_messages_chatter_received_idx --apply
maintain chat_messages_stream_received_idx --apply
maintain inspect
```

### Final live rewrite

[Full vacuum](https://www.postgresql.org/docs/16/sql-vacuum.html) exclusively
locks the live table. Schedule this step in a low-traffic window with healthy
workers, zero queued deployments or restarts, sufficient client timeouts and
a team monitoring ingestion, API latency and disk. Keep the worker connected.
Existing IRC sockets handle PING independently, but in-flight writes queue
in memory. A worker crash while blocked can lose pending traffic. If that
risk or delayed reads are unacceptable, defer only this step. No accumulated
archive is lost by waiting. Check accepted and persisted message counts and
raw links once the queue drains.

```sh
maintain rewrite --apply
archive --action verify
maintain inspect
space
archive --action schedule --apply
```

The rewrite command measures remaining live tuples, adds 12 bytes per row
and 12% heap margin, current index sizes and out-of-line storage, 512 MiB
sort allowance and 1.25 GiB operating reserve. This is a gate, not a hard
upper bound. Acquisition is limited to two seconds, the statement to 90.
If cancelled, inspect actual state and free space before retrying. Do not
enable scheduling until verification and ingestion checks pass.

Check a fresh backup and isolated restore including archive tables, sequence,
control state and migration ledger. Keep its worker stopped. For example, on the separate recovery host with
the intended connection settings, an empty database named by RESTORE_DB
and the validated custom dump named by DUMP, run the following.

```sh
pg_restore --exit-on-error --no-owner --no-acl --no-tablespaces -d "$RESTORE_DB" "$DUMP"
psql -X -v ON_ERROR_STOP=1 -d "$RESTORE_DB" <<'SQL'
UPDATE chat_archive_control SET enabled=false, scheduled=false;
ANALYZE chat_message_records;
ANALYZE chat_archive_entries;
ANALYZE chat_archive_blocks;
ANALYZE stream_sessions;
ANALYZE twitch_users;
SELECT count(*) FROM pg_class WHERE relname LIKE 'chat_%' AND reltablespace<>0;
SQL
```

Require zero non-default locations. Use the same CLI pointed at the recovery
database with its exact name before connecting a worker. Check counts, a busy and a rare
user, stream pages, search, community eligibility, linked wire and moderation.
The scheduled worker attempts at most 1,024 messages every five minutes by
default (294,912/day ceiling) and skips a conflicting live writer. A batch has
20 seconds to finish. New chat messages wait in worker memory during a batch and
keep their original timestamps. Monitor
archive progress and backlog. Disabling packing leaves dedupe and erasure
active. Erasure clears both copies and rewrites affected metadata slots within
the same privacy transaction. PostgreSQL dead tuples, WAL and older backups
still require the normal vacuum and protected backup lifecycle.

## Local rehearsal and planning limits

On PostgreSQL 16.16 with two CPUs and a 2,200 MiB container, the synthetic
control had 22,575,000 messages, 420,003 subjects, 147,000 stream records and
a 1% heavy user. Generation bypassed triggers and checks only during fixture
loading, then restored them and built dense indexes. The recent 6,275,000
references reuse 300,000 synthetic wire IDs. Real unique links, payload sizes,
fragmentation, worker load and backup duration will differ. A separate smaller
test included 20,856 retained records.

The constrained run used a simulated 6.13 GiB allowance against one-second
samples of actual PostgreSQL data-directory usage, including WAL and temporary
files. The guard used the measured delta in place of filesystem free bytes.
No filesystem quota was imposed. Production uses actual free bytes. The local
runner sampled at 1,000-batch boundaries as well as recording disk continuously.
Use smaller 100-batch stages for production.

| Measured item | Result |
| --- | --- |
| Chat including indexes, before and after | 7,754,227,712 to 6,197,092,352 bytes, down 20.1% |
| Historical messages | 16,300,000 at 251 bytes each including archive indexes |
| Packing | 7,959 committed batches in 18.2 minutes of active transfer |
| Intermediate index reclamation | 0.99 GiB returned by three concurrent rebuilds |
| Peak additional allocation and minimum headroom | 3.32 GiB and 2.81 GiB |
| Cumulative WAL generated across the isolated cluster | About 43.5 GiB, recycled throughout |
| Live rewrite | 43.3 s including size estimation, maximum queued worker latency 39.5 s |
| Backup during backfill | 1,123,644,324 bytes, 108 s to dump, 247 s to restore separately |

Both record-hash sums and row counts matched before and after, after restoring
the mixed snapshot and after further forward and reverse transfers there.
The full rewrite test persisted 640 concurrent worker messages with distinct
wire links and matching text. A separate blocked-write test verified matching
arrival timestamps for 80 messages after the worker timestamp change.
The live rewrite delayed a read by 26.8 seconds. Plan for longer waits on a
shared host. Application timeouts, an unexpected process exit or a restart
during that lock can disrupt service. Do not promise zero downtime.

## Rollback

```sh
archive --action disable --apply
archive --action verify
space
# Repeat in observed stages until moved=0 and verified archived=0.
archive --action unpack --apply --batches 100
archive --action verify
space
```

Prefer leaving the mixed reader deployed with packing paused. Expansion needs
room for the original live indexes and heap while archive files still exist.
Reserve at least the measured original live size plus WAL and temporary space
(estimate 13 GiB free after reclamation). Each reverse transaction restores
up to 16 blocks including post-transfer edits. Check fingerprints on a fenced
copy. Only after verified zero archived rows can old readers return. Leave the
additive schema in place. Reclaim empty archive tables in a later window if
needed. For corruption, restore the protected backup in isolation and reconcile
subsequent writes and erasures before serving it. Never silently resurrect
previously deleted data.
