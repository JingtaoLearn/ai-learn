#!/usr/bin/env python3
"""Hermes no-agent cron script. Hermes passes no arguments, so the job comes from the installed file name:
quant_daily_cn.py, quant_daily_us.py, quant_alerts.py, quant_train_cn.py, quant_train_us.py.

Calls the serving app through the ailearn->zhlearn tunnel and prints the Feishu text; empty stdout means
Hermes stays silent. The CN daily run also keeps an off-host copy of the database.
"""
import datetime
import json
import os
import pathlib
import shutil
import sqlite3
import sys
import urllib.request

ENV = pathlib.Path.home() / ".config/quant-signal/env"
BACKUPS = pathlib.Path.home() / ".local/share/quant-signal/backups"
KEEP = 30
# name -> (endpoint, query, timeout seconds)
JOBS = {
    "quant_daily_cn": ("daily", "?markets=cn,sge", 300),
    "quant_daily_us": ("daily", "?markets=us", 300),
    "quant_alerts": ("alerts", "", 60),
    "quant_train_cn": ("train", "?markets=cn,sge", 300),  # half-yearly picks after the last close of June / December
    "quant_train_us": ("train", "?markets=us", 300),
}


def call(cfg: dict, path: str, method: str, timeout: int):
    req = urllib.request.Request(cfg["QUANT_URL"] + path, method=method,
                                 headers={"Authorization": f"Bearer {cfg['QUANT_API_TOKEN']}"})
    return urllib.request.urlopen(req, timeout=timeout)


def backup(cfg: dict) -> None:
    """One verified snapshot per day (the CN job runs twice), newest KEEP kept, owner-only permissions."""
    BACKUPS.mkdir(parents=True, exist_ok=True)
    os.chmod(BACKUPS, 0o700)
    dst = BACKUPS / f"quant-{datetime.date.today().isoformat()}.db"
    if dst.exists():
        return
    tmp = dst.with_suffix(".tmp")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with call(cfg, "/api/jobs/backup", "GET", 120) as r, os.fdopen(fd, "wb") as f:
            expected = int(r.headers["Content-Length"])
            shutil.copyfileobj(r, f)
        if tmp.stat().st_size != expected:  # a dropped tunnel ends the stream without an error
            raise ValueError(f"truncated: {tmp.stat().st_size} of {expected} bytes")
        with open(tmp, "rb") as f:
            if f.read(16) != b"SQLite format 3\x00":
                raise ValueError("response is not a SQLite database")
        db = sqlite3.connect(f"file:{tmp}?mode=ro", uri=True)
        try:
            if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("integrity check failed")
        finally:
            db.close()
        tmp.rename(dst)
    finally:
        tmp.unlink(missing_ok=True)
    for old in sorted(BACKUPS.glob("quant-*.db"))[:-KEEP]:
        old.unlink()


def main() -> int:
    cfg = dict(line.split("=", 1) for line in ENV.read_text().split() if "=" in line)
    name = pathlib.Path(sys.argv[0]).stem
    job, query, timeout = JOBS[name]
    try:
        with call(cfg, f"/api/jobs/{job}{query}", "POST", timeout) as r:
            text = json.load(r)["text"]
        if text:
            print(text)
    except Exception as exc:  # alerts run every 10 minutes in the closing window; a miss is not worth a message
        if job != "alerts":
            print(f"❗趋势信号任务失败（{job}）：{exc}")
    if name == "quant_daily_cn":
        try:
            backup(cfg)
        except Exception as exc:
            print(f"❗备份失败：{exc}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
