# Closed stream, daily membership and wire storage

Install migrations 0037 through 0040 in order with the matching API, worker
and migration image. The combined binaries require all four migrations even
when packing is disabled. None performs a historical backfill. [Chat activation
and reclamation](indexed-chat-history.md) are independent. Run each backfill
and rewrite separately. Do not start them from the deployment timer.

## What changes

- `stream_snapshot_history` combines the writable `stream_snapshots` view and
  exact observation blocks. Store only plain samples with empty tags, no
  string metadata and a matching channel. Keep all title/category changes,
  the latest observation per stream and groups under eight live. Keep UUIDs,
  repeated counts, nulls, source runs, encoded times and updates. The UUID
  index finds candidate blocks by two suffixes and checks the full UUID.
- `stream_activity_history` and `channel_activity_history` expose all resolutions
  and all columns. Native rows remain writable. Both jobs require a stream
  ended before midnight UTC minus seven days and rows older than that cutoff.
  The normal rolling aggregation reads only overlapping viewer blocks. A
  wider historical repair reopens matching activity blocks before upserts.
  Confirm the successful `aggregation-boundary-repair-v1` marker and a normal
  lookback plus bucket width under seven days before activating activity.
  A deliberately wide repair requires enough room to unpack its window.
- `membership_daily_history` exposes all retained summaries. Only completed
  streams without a pending rollup, with 16–1,024 eligible login-only rows
  in a context, can be packed. Preserve native account foreign keys and
  anonymous, offline and noncanonical rows. The first new queue insert
  reopens the context transactionally before late rollups compute overlap.
  `membership_for_subject(account, login)` and the privacy transaction recheck
  the exact login after indexed candidate selection. Identity resolution and
  retention are unchanged. Keep raw evidence and existing account-ID reads.
- Wire grouping is optional for future maintenance batches. JOIN/PART,
  processed PRIVMSG and other lines occupy separate blocks in the existing
  format. The existing expiry procedures decide whether each record can
  expire. The one-day packing delay, seven-day and 30-day retention rules,
  protected links, source classification and same-transaction redactions
  are unchanged. No old blocks are rewritten to change their grouping.
  The manual legacy raw compactor still makes mixed blocks.

Use those history views for external reports. The application writes to the
live relations. Never modify block arrays directly. Plan future DDL against
the activity and membership composite array types as well as their live
tables. Rebuild the GIN indexes after a major PostgreSQL upgrade if key
functions or collation behavior change.

## Preflight

Follow [production deployment](production-deploy.md) for immutable image
builds, migrations, backup validation and service health. Drain old readers,
writers, repair jobs and SQL clients before enabling any new packing. Keep a
protected, tested recovery dump outside the data volume. Budget for it and
the next dump on root. Never restore over a serving database. Verify recent
ingestion, API and worker health, and privacy completion on a restored copy.

```sh
set -eu
umask 077
dc() { docker compose --env-file .env.production "$@"; }
dbsql() { dc exec -T postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; }
hist() { dc run --rm --no-deps -T migrate node dist/stream-history.js --database twitch_tracker "$@"; }
space() { dc exec -T postgres sh -c 'df -Pk "$PGDATA"'; df -Pk .; }
space
dbsql <<'SQL'
SELECT current_database(),pg_database_size(current_database()),sum(size) AS wal FROM pg_ls_waldir();
SHOW max_wal_size;
SHOW archive_mode;
SHOW temp_tablespaces;
SELECT count(*) FROM pg_replication_slots WHERE restart_lsn IS NOT NULL;
SELECT count(*) FROM pg_stat_activity WHERE backend_xmin IS NOT NULL AND xact_start < now()-interval '2 minutes';
SELECT count(*) FROM community_map_state WHERE id='current';
SELECT EXISTS(SELECT FROM ingestion_runs WHERE job_type='aggregation-boundary-repair-v1' AND status='succeeded');
SELECT relname,n_live_tup,n_dead_tup,pg_total_relation_size(relid)
FROM pg_stat_user_tables WHERE relname IN ('stream_snapshot_records','stream_activity_buckets','membership_daily_summaries',
  'viewer_history_blocks','activity_history_blocks','membership_history_blocks','raw_irc_records','raw_irc_payload_blocks');
SELECT grouped FROM wire_compaction_control;
SQL
for kind in viewers activity membership; do hist --kind "$kind" --action status; done
```

Check the exact application database, one current community state row,
no unresolved old snapshots, normal WAL recycling and the default data
mount. Stop for unexpected tablespaces, failed archiving, retained WAL,
invalid indexes or lag. Start with all flags false. Use the rollout's verified
database name instead of `twitch_tracker` if different.

## Optional online indexes

Check that external clients do not require a composite account/day index.
Run in psql outside a transaction. The new indexes cover non-null accounts
and the existing wire predicate, respectively. The wire query still orders
equal timestamps by UUID with an incremental sort. Large bursts of tied
timestamps need checking on the target. Keep the existing login, day and
primary indexes. Budget both new indexes, sort space and WAL before starting.

```sh
dbsql < packages/db/online-migrations/0038_membership_indexes.sql
space
```

The script verifies both PostgreSQL 16 definitions before dropping either
superseded index. On failure check `pg_index.indisvalid` and `indisready`.
Remove only an invalid new index concurrently while its old index remains
valid, then rerun. To reverse, recreate the two originals concurrently,
confirm validity and only then retire the two replacements concurrently.

```sql
CREATE INDEX CONCURRENTLY membership_daily_user_day_idx ON membership_daily_summaries(chatter_user_id,day);
CREATE INDEX CONCURRENTLY raw_membership_expiry_idx ON raw_irc_records(received_at,id) WHERE parsed_command IN ('!JOIN','!PART');
SELECT indexrelid::regclass,indisvalid,indisready FROM pg_index
WHERE indexrelid IN ('membership_daily_user_day_idx'::regclass,'raw_membership_expiry_idx'::regclass);
```

## Canary and transfer

Use one job at a time, starting with activity, then viewers, then membership.
Keep at least 2.5 GiB free on the PostgreSQL volume throughout, more if
observed WAL, growth or other jobs require it. Before each job allow for
the archive growing alongside the entire unreclaimed source. As a starting
gate, require the reserve plus the current total source size. This is a
planning allowance. Check the actual growth and reduce stage sizes when
needed. Avoid simultaneous dumps, index work or another migration.

```sh
kind=activity   # repeat separately for viewers and membership
hist --kind "$kind" --action enable --apply
hist --kind "$kind" --action pack --apply --batches 1
hist --kind "$kind" --action status
space
# Repeat this stage with fresh space and latency checks until done=true.
hist --kind "$kind" --action pack --apply --batches 25
space
hist --kind "$kind" --action verify
```

Enable selects manual mode. Each call commits one bounded batch at a time.
An interrupted transaction rolls back without invalidating earlier batches.
An empty batch may still advance the cursor. Exit code 2 reports contention,
so retry after the competing writer exits. A zero exit with `done=false`
requires another stage. Stop on any other failure, growing queues, repeated
timeouts, high lock waits or insufficient free space. Inspect the kind's
status and verify before resuming. Never move a cursor manually.

On a **fenced copy** compare per-table canonical fingerprints before and
after each transfer and reversal. The commands below run against the same
Compose project as the other steps. Use a private directory. Do not pause
production ingestion to obtain matching live hashes. New rows and erasures
legitimately change those hashes.

```sh
fingerprint() { dc run --rm --no-deps -T migrate node dist/verify-storage.js --database twitch_tracker "$@"; }
evidence=$(mktemp -d)
scope=--streams-only  # use --daily-only for membership
fingerprint "$scope" > "$evidence/before.json"
# Run the transfer on the fenced copy here.
fingerprint "$scope" > "$evidence/after.json"
node -e 'const fs=require("node:fs"),read=p=>JSON.parse(fs.readFileSync(p)).fingerprints; require("node:assert/strict").deepEqual(read(process.argv[1]),read(process.argv[2]))' "$evidence/before.json" "$evidence/after.json"
```

In production check stream and channel charts and pagination, latest viewer
selection, chat and membership totals, community windows, worker heartbeat
and ingestion lag before continuing. Full verification and fingerprinting
can spill to temporary disk. Run separately from transfers and rewrites.

## Returning space and scheduling

Plain vacuum makes freed pages reusable. To return space to the filesystem,
run the following only after verification, one live relation per approved
maintenance window. The full rewrite takes an exclusive lock on its table.
It can block related reads and writes until commit. Keep collectors running,
budget queued writes, avoid restarts and defer reclamation if the service
cannot tolerate the pause. Recheck free space after packing. Require at
least the 2.5 GiB reserve **plus** 1.5 times the current live relation size
including indexes for the rewrite and sorting. Recheck WAL and long
transactions immediately beforehand. No extra tablespace is needed.

```sh
hist --kind "$kind" --action disable --apply
case "$kind" in
  viewers) live=stream_snapshot_records; blocks=viewer_history_blocks ;;
  activity) live=stream_activity_buckets; blocks=activity_history_blocks ;;
  membership) live=membership_daily_summaries; blocks=membership_history_blocks ;;
  *) exit 1 ;;
esac
space
dbsql <<SQL
SELECT pg_total_relation_size('$live') * 1.5 + 2684354560 AS required_free_bytes;
SQL
# Check the gate before this separate operation.
dbsql <<SQL
SET lock_timeout='2s';
SET statement_timeout='5min';
SET maintenance_work_mem='64MB';
SET max_parallel_maintenance_workers=0;
VACUUM (FULL, ANALYZE) $live;
ANALYZE $blocks;
SQL
space
hist --kind "$kind" --action verify
hist --kind "$kind" --action schedule --apply
```

If the rewrite times out, verify the existing mixed data and free space
before retrying. Each scheduled job uses a separate short transaction.
Activity runs after aggregation releases its bucket locks. Its count appears
in the aggregation heartbeat. Viewers and membership run in maintenance.
A count of -1 indicates contention and the next tick retries the same cursor.
At the default five minutes this checks up to 18,432
sessions or contexts per job per day. Long streams may consume several
ticks. Monitor the revision, time between complete passes, counts of
eligible rows, hot growth and contention. Use manual stages to catch up if
necessary. Disable automatic packing before changing the rolling lookback
or replaying a large period.

Wire grouping has a separate switch. Enable after checking the new worker.
Turn it off with the same statement and `false`. All previous blocks remain
readable with either setting.

```sh
dbsql <<'SQL'
UPDATE wire_compaction_control SET grouped=true WHERE singleton RETURNING grouped;
SQL
```

## Rollback and recovery

Prefer leaving mixed readers installed while paused. To return to live
rows, reserve the original total size of the relevant source plus at least
30% for index growth and 2.5 GiB for working space. The archive can remain
allocated even after its last block is gone. Allow for subsequent writes.
Unpack one job at a time.

```sh
hist --kind "$kind" --action disable --apply
# Repeat in monitored stages through done=true and has_blocks=false.
hist --kind "$kind" --action unpack --apply --batches 25
space
hist --kind "$kind" --action verify
hist --kind "$kind" --action status
```

Check zero blocks for all three jobs and complete the separate chat rollback
before reverting to readers that lack the corresponding history views. Keep
the additive schema installed. A mixed dump includes flags and cursors.
Restore with `pg_restore --exit-on-error --no-owner --no-acl --no-tablespaces`
to a separate empty PostgreSQL 16 database. Keep workers stopped there,
disable scheduling, verify all jobs and reconcile later writes, retention
and privacy actions before serving a recovered copy. Backups and WAL remain
sensitive and follow their existing retention and access controls.

## Local PostgreSQL 16.16 rehearsal

Synthetic rows, two CPUs, 1,700 MiB container limit. Bytes include heaps,
TOAST and indexes after live rewrites. The stream jobs share another 65,536
bytes of control state. These fixtures were deliberately closed and old.

| Input | Rows transferred / input | Before bytes | After bytes |
| --- | ---: | ---: | ---: |
| Viewers, 10,000 streams | 770,000 / 800,000 | 170,885,120 | 57,262,080 |
| Activity, same streams | 500,000 / 500,000 | 72,835,072 | 11,296,768 |
| Daily summaries, 2,000 contexts | 225,000 / 300,000 | 64,397,312 | 25,878,528 |

- Viewer and activity together fell 71.8%. Forward transfer took 13.7 and
  2.9 seconds respectively. The two archives allocated 60.7 MB before
  reclamation. Cumulative WAL was about 353 MB. Reversal of the restored
  viewer data grew the live table to 212 MB before vacuum, illustrating why
  reversing requires more room than the original compact heap and indexes.
- The narrower membership indexes were already present for the daily trial.
  The final 220,838 rows took 8.6 seconds with 43 MB of WAL. One late queue
  insert reopened roughly 112 summaries in 6.5 ms. Removing 15 archived days
  by login took 11 ms. The 75% eligibility assumption is synthetic.
- Whole-record sums with two seeds matched before packing, after packing,
  after a custom-format restore, and after reversal. A 64.7 MB combined dump
  included 600,000 synthetic wire rows with short repeated lines. It cannot
  predict production backup size. Wire grouping was tested separately.
- Warm single-stream aggregate reads took under 1 ms. A 50-row channel page
  after skipping 300 took 2.8 ms for viewers and 1.9 ms for activity.
  The viewer page took 1.2 ms before packing. Broadcaster reads can still
  expand many blocks on very long histories. The recent empty viewer window
  went from 11.5 to 1.7 ms. Unchanged 10,000-row activity upserts took
  89–90 ms with the final guard versus 247–253 ms with a pre-insert guard.
- A separate 300,000-summary index trial cut the user index from 4.05 MB
  to 0.65 MB with 25% linked accounts. The partial wire index fell from
  12.21 to 2.33 MB for 300,000 JOIN/PART records, twenty per timestamp.
  A warm 500-row expiry took about 48–51 ms in both layouts.
- Grouping 51,200 synthetic wire lines cut stored payload bytes from
  5,257,982 to 5,169,592. Both variants expired the same 20,480 records.
  Every line, source flag and remaining payload matched. A paired run
  observed 9.2 versus 3.0 MB of cluster WAL during expiry, with similar
  compaction and expiry times. Cluster WAL includes unrelated activity and
  checkpoint effects. No whole-database savings are assumed for grouping.

At the earlier 1.96 GiB viewer and 0.90 GiB activity allocations, a planning
range of 50–85% movable viewers and 65–90% movable activity at these per-row
rates suggests roughly 1.2–1.8 GiB combined savings. For a 1.85 GiB daily
table, 25–75% eligibility would suggest 0.37–1.11 GiB more. Confirm age,
metadata density, block occupancy, account linkage, bloat and actual size
changes on the canary. These estimates give no credit for index-only changes
or backup savings. Growth depends on the number of eligible new rows, not
elapsed days. The synthetic closed rows used about 64 bytes per packed
viewer, 23 per activity bucket and 43 per daily summary.
