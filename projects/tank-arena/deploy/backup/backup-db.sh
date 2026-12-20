#!/usr/bin/env bash
# Online backup of the Tank Arena database into ~/backups/tank-arena, run daily by tank-arena-backup.timer.
set -euo pipefail
umask 077

container=tank-arena-app
db=/data/tank-arena.db
root="${HOME:?}/backups/tank-arena"
stamp=$(date -u +%Y%m%d-%H%M%S)
name="tank-arena-$stamp.db"
# Unique per run, inside the container beside the database.
tmp="/data/.backup-$stamp-$$.db"
# Hidden until complete, so retention never counts a partial file.
part="$root/daily/.$name"

# A run caught up at boot can start before Docker has the app up.
for _ in {1..30}; do
  [[ $(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null) == true ]] && break
  sleep 10
done

mkdir -p "$root/daily"
trap 'docker exec "$container" rm -f -- "$tmp" >/dev/null 2>&1 || true; rm -f -- "$part" "$part.gz"' EXIT
size=$(docker exec -i "$container" node --disable-warning=ExperimentalWarning --input-type=module - "$db" "$tmp" <<'JS'
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [db, target] = process.argv.slice(2);
// Read-only: the backup can never write to the live database.
const live = new DatabaseSync(db, { readOnly: true });
live.exec("PRAGMA busy_timeout = 10000");
live.prepare("VACUUM INTO ?").run(target);
live.close();
const copy = new DatabaseSync(target, { readOnly: true });
const result = copy.prepare("PRAGMA integrity_check").all().map((row) => row.integrity_check).join("; ");
copy.close();
if (result !== "ok") {
  console.error(`integrity_check on the copy: ${result}`);
  process.exit(1);
}
console.log(statSync(target).size);
JS
)
docker cp "$container:$tmp" "$part"
docker exec "$container" rm -- "$tmp"
gzip -- "$part"
mv -- "$part.gz" "$root/daily/$name.gz"
retention=$("$(dirname -- "$0")/prune-backups.sh" "$root")
echo "Backed up $db ($(numfmt --to=iec "$size")) to $root/daily/$name.gz" \
  "($(numfmt --to=iec "$(stat -c %s -- "$root/daily/$name.gz")")), integrity ok; $retention"
