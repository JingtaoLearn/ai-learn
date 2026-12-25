#!/usr/bin/env bash
# Backup retention under <root>: daily/ keeps only its newest backup, and weekly/ (from the old policy) keeps none.
# Deletes only files named like a backup, directly in those two directories.
set -euo pipefail

cd -- "${1:?usage: prune-backups.sh <backup root>}"
mkdir -p daily
name='tank-arena-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9].db.gz'

# Oldest first, since the names carry a UTC timestamp.
mapfile -t daily < <(find daily -maxdepth 1 -type f -name "$name" | sort)
mapfile -t weekly < <(find weekly -maxdepth 1 -type f -name "$name" 2>/dev/null | sort)

old=$(( ${#daily[@]} > 1 ? ${#daily[@]} - 1 : 0 ))
if (( old )); then rm -- "${daily[@]:0:old}"; fi
if (( ${#weekly[@]} )); then rm -- "${weekly[@]}"; fi
echo "$(( ${#daily[@]} - old )) kept, $(( old + ${#weekly[@]} )) removed"
