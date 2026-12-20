#!/usr/bin/env bash
# Backup retention under <root>: daily/ keeps its newest 7; the first backup of each ISO week is linked into
# weekly/, which keeps its newest 4. Deletes only files named like a backup, directly in those two directories.
set -euo pipefail

cd -- "${1:?usage: prune-backups.sh <backup root>}"
mkdir -p daily weekly
name='tank-arena-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].db.gz'
# ISO week of a backup, from the UTC date in its name.
week() { local stamp=${1##*/tank-arena-}; date -u -d "${stamp:0:8}" +%G-W%V; }

# Oldest first, since the names carry a UTC timestamp.
mapfile -t daily < <(find daily -maxdepth 1 -type f -name "$name" | sort)
mapfile -t weekly < <(find weekly -maxdepth 1 -type f -name "$name" | sort)

latest=""
if (( ${#weekly[@]} )); then latest=$(week "${weekly[-1]}"); fi
promoted=0
for f in "${daily[@]}"; do
  w=$(week "$f")
  # Only weeks after the newest weekly backup, so a week pruned from weekly/ never comes back.
  if [[ $w > $latest ]]; then
    # A hard link appears whole and takes no space.
    ln -- "$f" weekly/
    weekly+=("weekly/${f#daily/}")
    latest=$w
    promoted=$((promoted + 1))
  fi
done

old_daily=$(( ${#daily[@]} > 7 ? ${#daily[@]} - 7 : 0 ))
old_weekly=$(( ${#weekly[@]} > 4 ? ${#weekly[@]} - 4 : 0 ))
if (( old_daily )); then rm -- "${daily[@]:0:old_daily}"; fi
if (( old_weekly )); then rm -- "${weekly[@]:0:old_weekly}"; fi
echo "$(( ${#daily[@]} - old_daily )) daily and $(( ${#weekly[@]} - old_weekly )) weekly kept," \
  "$promoted promoted, $(( old_daily + old_weekly )) removed"
