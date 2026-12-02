"""SQLite persistence: watchlist, bars, signal/alert events, trades, settings, training runs."""
from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path

INSTRUMENTS = """CREATE TABLE IF NOT EXISTS instruments (
  symbol TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, code TEXT NOT NULL,
  market TEXT NOT NULL, currency TEXT NOT NULL, unit TEXT NOT NULL DEFAULT '',
  operator TEXT NOT NULL DEFAULT 'ols', op_params TEXT NOT NULL DEFAULT '{}', buy REAL NOT NULL, sell REAL NOT NULL,
  buy_bps REAL NOT NULL, sell_bps REAL NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
  refreshed_at TEXT, refresh_error TEXT,
  hold_code TEXT, hold_unit TEXT NOT NULL DEFAULT '股', lot REAL NOT NULL DEFAULT 1,
  full_mode TEXT NOT NULL DEFAULT 'amount', full_value REAL, hold_price REAL, hold_price_at TEXT,
  params_origin TEXT NOT NULL DEFAULT 'seed', advice INTEGER NOT NULL DEFAULT 0 CHECK (advice IN (0, 1))
)"""
SCHEMA = [INSTRUMENTS, """CREATE TABLE IF NOT EXISTS bars (
  symbol TEXT NOT NULL, date TEXT NOT NULL, open REAL, high REAL, low REAL, close REAL,
  volume REAL, provisional INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (symbol, date)
)""", """CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, kind TEXT NOT NULL,
  date TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (symbol, kind, date, action)
)""", """CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, date TEXT NOT NULL, side TEXT NOT NULL,
  price REAL NOT NULL, qty REAL, note TEXT, signal_date TEXT, created_at TEXT NOT NULL
)""", """CREATE TABLE IF NOT EXISTS feedback (
  symbol TEXT NOT NULL, signal_date TEXT NOT NULL, action TEXT NOT NULL, response TEXT NOT NULL,
  trade_id INTEGER, created_at TEXT NOT NULL, PRIMARY KEY (symbol, signal_date, action)
)""", "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)", """CREATE TABLE IF NOT EXISTS trainings (
  id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, created_at TEXT NOT NULL, data_end TEXT NOT NULL,
  method TEXT NOT NULL, picks TEXT NOT NULL, live_from TEXT
)""", "CREATE INDEX IF NOT EXISTS trainings_symbol ON trainings (symbol, id)"]
VERSION = 2

# hold_code: the traded vehicle (an ETF for an index; NULL = the instrument itself).
# full_mode/full_value define 100% (amount | qty | weight of total capital).
# operator/op_params/buy/sell: the live rule (for trained instruments, the latest pick).
# params_origin: trained (live = the walk-forward picks) | seed (default rule, not trained or not yet switched on)
#   | manual (hand-picked, locked: training never changes it).
# advice: 1 = buy/sell instructions, 0 = reference only (the owner decides; evidence per instrument is too noisy to automate).
SEED = [
    {"symbol": "AU9999", "name": "黄金 Au99.99", "provider": "sina_gold", "code": "AU9999", "market": "sge",
     "currency": "CNY", "unit": "元/克", "op_params": '{"ema": 1, "window": 55}', "buy": 0.175, "sell": -0.275, "buy_bps": 30,
     "sell_bps": 30, "hold_unit": "克", "params_origin": "manual", "advice": 1},
    {"symbol": "601328", "name": "交通银行", "provider": "yahoo", "code": "601328.SS", "market": "cn",
     "currency": "CNY", "unit": "元", "buy_bps": 8, "sell_bps": 13, "lot": 100},
    {"symbol": "000300", "name": "沪深300", "provider": "sina_index", "code": "sh000300", "market": "cn",
     "currency": "CNY", "unit": "点", "hold_code": "sh510300", "hold_unit": "份", "lot": 100},
    {"symbol": "000510", "name": "中证A500", "provider": "sina_index", "code": "sh000510", "market": "cn",
     "currency": "CNY", "unit": "点", "hold_code": "sh560610", "hold_unit": "份", "lot": 100},
    {"symbol": "MSFT", "name": "微软 MSFT", "provider": "yahoo", "code": "MSFT", "market": "us",
     "currency": "USD", "unit": "$", "buy_bps": 2, "sell_bps": 2},
]
# Fallback until an instrument has enough history to train (or until the owner switches training on).
DEFAULT_RULE = {"operator": "ols", "op_params": {"ema": 21, "window": 250}, "buy": 0.02, "sell": 0.0}
SEED_DEFAULTS = {**DEFAULT_RULE, "op_params": json.dumps(DEFAULT_RULE["op_params"]), "buy_bps": 3, "sell_bps": 3}
COLUMNS = ("symbol", "name", "provider", "code", "market", "currency", "unit", "operator", "op_params",
           "buy", "sell", "buy_bps", "sell_bps")


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


class Store:
    def __init__(self, path: str | Path):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._lock = threading.Lock()
        for ddl in SCHEMA:
            self._db.execute(ddl)
        if self._db.execute("PRAGMA user_version").fetchone()[0] < VERSION:
            self._migrate_v2()
        if not self._db.execute("SELECT 1 FROM instruments LIMIT 1").fetchone():
            for i, row in enumerate(SEED):
                inst = {**SEED_DEFAULTS, **row, "sort": i}
                self._db.execute(f"INSERT INTO instruments ({','.join(inst)}) VALUES ({','.join('?' * len(inst))})",
                                 list(inst.values()))

    def _migrate_v2(self) -> None:
        """One-off (remove once live): window/ema columns -> operator + op_params JSON, start_date dropped (every rule
        starts after the same warm-up), parameter events carry labels."""
        from .operators import Rule
        db = self._db
        cols = [r["name"] for r in db.execute("PRAGMA table_info(instruments)")]
        db.execute("BEGIN IMMEDIATE")
        try:
            if "window" in cols:
                keep = [c for c in cols if c not in ("window", "ema", "start_date")]
                db.execute("ALTER TABLE instruments RENAME TO instruments_old")
                db.execute(INSTRUMENTS)
                db.execute(f"INSERT INTO instruments ({','.join(keep)}, operator, op_params) SELECT {','.join(keep)}, 'ols', "
                           "json_object('ema', ema, 'window', window) FROM instruments_old")
                db.execute("DROP TABLE instruments_old")
                for e in db.execute("SELECT id, detail FROM events WHERE kind='params'").fetchall():
                    d = json.loads(e["detail"])
                    lab = lambda r: Rule.of("ols", {"window": r["window"], "ema": r["ema"]}, r["buy"], r["sell"]).label()
                    if "window" in d.get("from", {}):
                        db.execute("UPDATE events SET detail=? WHERE id=?", (json.dumps(
                            {"from": lab(d["from"]), "to": lab(d["to"]), "origin": d.get("origin")}, ensure_ascii=False), e["id"]))
            db.execute(f"PRAGMA user_version={VERSION}")
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK")
            raise
        db.execute("VACUUM")

    @contextmanager
    def tx(self):
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                yield self._db
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise

    def q(self, sql: str, args=()) -> list[dict]:
        with self._lock:
            return [dict(r) for r in self._db.execute(sql, args).fetchall()]

    # instruments
    def instruments(self, enabled_only: bool = False) -> list[dict]:
        where = "WHERE enabled=1" if enabled_only else ""
        return self.q(f"SELECT * FROM instruments {where} ORDER BY sort, symbol")

    def instrument(self, symbol: str) -> dict | None:
        rows = self.q("SELECT * FROM instruments WHERE symbol=?", (symbol,))
        return rows[0] if rows else None

    def upsert_instrument(self, inst: dict, sort: int | None = None) -> None:
        cols = list(COLUMNS)
        vals = [inst[c] for c in cols]
        if sort is not None:
            cols.append("sort")
            vals.append(sort)
        sets = ",".join(f"{c}=excluded.{c}" for c in cols if c != "symbol")
        with self.tx() as db:
            db.execute(f"INSERT INTO instruments ({','.join(cols)}) VALUES ({','.join('?' * len(cols))}) "
                       f"ON CONFLICT(symbol) DO UPDATE SET {sets}", vals)

    def update_instrument(self, symbol: str, **fields) -> None:
        with self.tx() as db:
            db.execute(f"UPDATE instruments SET {','.join(f'{k}=?' for k in fields)} WHERE symbol=?",
                       [*fields.values(), symbol])

    def delete_instrument(self, symbol: str) -> None:
        with self.tx() as db:
            for table in ("instruments", "bars", "events", "trades", "feedback", "trainings"):
                db.execute(f"DELETE FROM {table} WHERE symbol=?", (symbol,))

    # bars
    def replace_bars(self, symbol: str, bars: list[dict]) -> None:
        with self.tx() as db:
            db.execute("DELETE FROM bars WHERE symbol=?", (symbol,))
            db.executemany(
                "INSERT INTO bars VALUES (?,?,?,?,?,?,?,?)",
                [(symbol, b["date"], b["open"], b["high"], b["low"], b["close"], b.get("volume", 0),
                  int(b.get("provisional", 0))) for b in bars])
            db.execute("UPDATE instruments SET refreshed_at=?, refresh_error=NULL WHERE symbol=?",
                       (now_iso(), symbol))

    def bars(self, symbol: str) -> list[dict]:
        return self.q("SELECT date, open, high, low, close, volume, provisional FROM bars "
                      "WHERE symbol=? ORDER BY date", (symbol,))

    # events
    def add_event(self, symbol: str, kind: str, date: str, action: str, detail: dict) -> bool:
        """Insert once; False if this (symbol, kind, date, action) already exists."""
        with self.tx() as db:
            cur = db.execute("INSERT OR IGNORE INTO events (symbol, kind, date, action, detail, created_at) "
                             "VALUES (?,?,?,?,?,?)",
                             (symbol, kind, date, action, json.dumps(detail, ensure_ascii=False), now_iso()))
            return cur.rowcount == 1

    def events(self, symbol: str | None = None, limit: int = 50) -> list[dict]:
        where, args = ("WHERE symbol=?", (symbol,)) if symbol else ("", ())
        rows = self.q(f"SELECT * FROM events {where} ORDER BY id DESC LIMIT ?", (*args, limit))
        for r in rows:
            r["detail"] = json.loads(r["detail"])
        return rows

    # settings
    def setting(self, key: str, default: str | None = None) -> str | None:
        rows = self.q("SELECT value FROM settings WHERE key=?", (key,))
        return rows[0]["value"] if rows else default

    def set_setting(self, key: str, value: str | None) -> None:
        with self.tx() as db:
            if value is None:
                db.execute("DELETE FROM settings WHERE key=?", (key,))
            else:
                db.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (key, value))

    # the user's real trades and answers to model signals
    def add_trade(self, symbol: str, date: str, side: str, price: float, qty: float | None,
                  note: str | None, signal_date: str | None) -> int:
        with self.tx() as db:
            tid = db.execute("INSERT INTO trades (symbol, date, side, price, qty, note, signal_date, created_at) "
                             "VALUES (?,?,?,?,?,?,?,?)",
                             (symbol, date, side, price, qty, note, signal_date, now_iso())).lastrowid
            if signal_date:
                db.execute("INSERT OR REPLACE INTO feedback VALUES (?,?,?,?,?,?)",
                           (symbol, signal_date, side, "DONE", tid, now_iso()))
            return tid

    def delete_trade(self, trade_id: int) -> None:
        with self.tx() as db:
            db.execute("DELETE FROM feedback WHERE trade_id=?", (trade_id,))
            db.execute("DELETE FROM trades WHERE id=?", (trade_id,))

    def trades(self, symbol: str | None = None) -> list[dict]:
        where, args = ("WHERE symbol=?", (symbol,)) if symbol else ("", ())
        return self.q(f"SELECT * FROM trades {where} ORDER BY date, id", args)

    def answer(self, symbol: str, signal_date: str, action: str, response: str) -> None:
        with self.tx() as db:
            db.execute("INSERT OR REPLACE INTO feedback VALUES (?,?,?,?,NULL,?)",
                       (symbol, signal_date, action, response, now_iso()))

    def unanswer(self, symbol: str, signal_date: str, action: str) -> None:
        with self.tx() as db:
            db.execute("DELETE FROM feedback WHERE symbol=? AND signal_date=? AND action=?", (symbol, signal_date, action))

    def feedback(self, symbol: str) -> list[dict]:
        return self.q("SELECT * FROM feedback WHERE symbol=?", (symbol,))

    # walk-forward training runs (picks only; paths are rebuilt from the bars when read)
    def add_training(self, symbol: str, data_end: str, method: dict, picks: list[dict]) -> int:
        with self.tx() as db:
            return db.execute("INSERT INTO trainings (symbol, created_at, data_end, method, picks, live_from) "
                              "VALUES (?,?,?,?,?,?)",
                              (symbol, now_iso(), data_end, json.dumps(method), json.dumps(picks), data_end)).lastrowid

    def set_live_from(self, training_id: int, date: str) -> None:
        with self.tx() as db:
            db.execute("UPDATE trainings SET live_from=? WHERE id=?", (date, training_id))

    def training(self, symbol: str) -> dict | None:
        rows = self.q("SELECT * FROM trainings WHERE symbol=? ORDER BY id DESC LIMIT 1", (symbol,))
        if not rows:
            return None
        return {**rows[0], "method": json.loads(rows[0]["method"]), "picks": json.loads(rows[0]["picks"])}

    def backup(self, path: str | Path) -> None:
        """Consistent snapshot of the live DB (WAL included)."""
        dst = sqlite3.connect(str(path))
        try:
            with self._lock:
                self._db.backup(dst)
            dst.execute("PRAGMA journal_mode=DELETE")  # a single self-contained file, readable read-only
        finally:
            dst.close()
