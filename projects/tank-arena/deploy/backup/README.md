# Database Backups

A systemd user timer on the server backs up the Tank Arena database every day at 06:30 UTC. That time is outside the server's daily power-off (18:00–22:00 UTC), and `Persistent=true` starts a run missed while the server was off at its next boot.

Each run of [`backup-db.sh`](backup-db.sh):

1. Waits up to 5 minutes for the `tank-arena-app` container, since a run caught up at boot can start before Docker brings it up.
2. Inside the container, copies `/data/tank-arena.db` with `VACUUM INTO` (`node:sqlite`, reading the live database read-only while the server keeps running) to a unique temporary file under `/data`. It fails unless `PRAGMA integrity_check` on the copy returns `ok`.
3. Copies the file out with `docker cp`, removes the temporary file in the container and compresses the copy with gzip to `~/backups/tank-arena/daily/tank-arena-YYYYMMDD-HHMMSS.db.gz` (UTC).
4. Applies the retention in [`prune-backups.sh`](prune-backups.sh). `daily/` keeps its newest 7 backups. The first backup of each ISO week is hard-linked into `weekly/` (no extra space), which keeps its newest 4. Only files named like a backup, directly in those two directories, are ever deleted.
5. Logs one line: `Backed up /data/tank-arena.db (<size>) to <file> (<size>), integrity ok; 7 daily and 4 weekly kept, 1 promoted, 1 removed`.

Any failure exits non-zero, so the unit shows `failed`. A failed run removes only its own partial files and applies no retention. Backups hold the whole database, private environments included, so the script writes them with umask 077.

## Install

On the server, as the user that runs the app's Compose stack (a member of the `docker` group). The service runs the script from the `~/ai-learn` checkout, so a pull updates it; edit `ExecStart` if the checkout lives elsewhere.

```bash
mkdir -p ~/.config/systemd/user
cp ~/ai-learn/projects/tank-arena/deploy/backup/tank-arena-backup.{service,timer} ~/.config/systemd/user/
loginctl enable-linger "$USER"   # run user timers, and the catch-up at boot, without a login session
systemctl --user daemon-reload
systemctl --user enable --now tank-arena-backup.timer
systemctl --user list-timers tank-arena-backup.timer
```

## Run once by hand

Before an upgrade, or to check the setup:

```bash
systemctl --user start tank-arena-backup.service   # returns when the run ends
journalctl --user -u tank-arena-backup.service -n 5
```

`~/ai-learn/projects/tank-arena/deploy/backup/backup-db.sh` runs the same backup in the foreground.

## Restore

Stop the app, move the current database files aside inside the volume, unpack the backup in their place and start the app again:

```bash
cd ~/ai-learn/projects/tank-arena
backup=~/backups/tank-arena/daily/tank-arena-YYYYMMDD-HHMMSS.db.gz   # or one from weekly/
docker compose stop tank-arena
docker run --rm --volumes-from tank-arena-app -v "$backup:/restore.db.gz:ro" node:24-slim sh -c '
  set -e
  aside=/data/before-restore-$(date -u +%Y%m%d-%H%M%S)
  mkdir "$aside"
  mv /data/tank-arena.db* "$aside"/
  gunzip -c /restore.db.gz > /data/tank-arena.db'
docker compose start tank-arena
```

The old database, with its `-wal` and `-shm` files, stays in `/data/before-restore-*` until you remove it. Moving the WAL aside matters: SQLite would otherwise replay the old database's WAL into the restored file.
