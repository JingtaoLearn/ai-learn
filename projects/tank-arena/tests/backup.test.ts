import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

const BACKUP_DIR = fileURLToPath(new URL("../deploy/backup/", import.meta.url));
const PRUNE = path.join(BACKUP_DIR, "prune-backups.sh");
const backup = (date: string) => `tank-arena-${date}-063000.db.gz`;

/** A fresh backup root holding `entries`, each file containing its own path; a trailing "/" makes a directory. */
function backupRoot(entries: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tank-backups-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const entry of entries) {
    const full = path.join(root, entry);
    fs.mkdirSync(entry.endsWith("/") ? full : path.dirname(full), { recursive: true });
    if (!entry.endsWith("/")) fs.writeFileSync(full, entry);
  }
  return root;
}

const files = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[])
  .map((entry) => entry.replaceAll("\\", "/"))
  .filter((entry) => fs.statSync(path.join(root, entry)).isFile())
  .sort();

it("keeps the newest 7 daily backups and the first backup of each ISO week, newest 4, and touches nothing else", () => {
  const others = [
    "daily/notes.txt",
    "daily/tank-arena-20261101-063000.db",
    "daily/.tank-arena-20261101-063000.db.gz",
    "daily/tank-arena-2026110-063000.db.gz",
    `daily/old/${backup("20261101")}`,
    "weekly/tank-arena-manual.db.gz",
    backup("20261101")
  ];
  const root = backupRoot([
    ...["20261130", "20261207", "20261214", "20261221"].map((date) => `weekly/${backup(date)}`),
    // 11-26 falls in the week before the oldest weekly backup; 2027-01-01 to 01-03 still belong to ISO week 2026-W53.
    ...["20261126", "20261227", "20261228", "20261229", "20261230", "20261231", "20270101", "20270102", "20270103", "20270104"]
      .map((date) => `daily/${backup(date)}`),
    `daily/${backup("20261102")}/`,
    ...others
  ]);
  const kept = [
    ...others,
    ...["20261229", "20261230", "20261231", "20270101", "20270102", "20270103", "20270104"].map((date) => `daily/${backup(date)}`),
    ...["20261214", "20261221", "20261228", "20270104"].map((date) => `weekly/${backup(date)}`)
  ].sort();

  const first = spawnSync("bash", [PRUNE, root], { encoding: "utf8" });
  expect(first.stderr).toBe("");
  expect(first.status).toBe(0);
  // Week 2026-W53 starts on 12-28 and 2027-W01 on 01-04; 11-26 is not brought back.
  expect(first.stdout).toBe("7 daily and 4 weekly kept, 2 promoted, 5 removed\n");
  expect(files(root)).toEqual(kept);
  expect(fs.statSync(path.join(root, "daily", backup("20261102"))).isDirectory()).toBe(true);
  // The weekly backup outlives the daily one it came from.
  expect(fs.readFileSync(path.join(root, "weekly", backup("20261228")), "utf8")).toBe(`daily/${backup("20261228")}`);

  const again = spawnSync("bash", [PRUNE, root], { encoding: "utf8" });
  expect(again.stdout).toBe("7 daily and 4 weekly kept, 0 promoted, 0 removed\n");
  expect(files(root)).toEqual(kept);
});

it("deletes nothing without a backup root", () => {
  const daily = Array.from({ length: 9 }, (_, i) => `daily/${backup(`202612${10 + i}`)}`);
  const root = backupRoot(daily);
  for (const args of [[], [""]]) {
    const run = spawnSync("bash", [PRUNE, ...args], { cwd: root, encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("usage: prune-backups.sh <backup root>");
  }
  expect(files(root)).toEqual(daily);
});

it("ships backup scripts that bash parses", () => {
  for (const script of ["backup-db.sh", "prune-backups.sh"]) {
    const run = spawnSync("bash", ["-n", path.join(BACKUP_DIR, script)], { encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  }
});
