# Copyright (C) 2026 Miqdad
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# This file is part of Luna. See LICENSE and NOTICE at the repository root.
"""Minimal privacy-respecting analytics for Luna.

Only the account id, an event kind/name, a small JSON payload and timestamps are
stored. IP addresses, user agents and cookies are never written here. Recording
is best effort: a broken analytics database must not fail a user request.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from .accounts import count_users, get_db_path, open_db

logger = logging.getLogger(__name__)

_ANALYTICS_SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    meta TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_events_created ON events(created_at);
CREATE INDEX IF NOT EXISTS ix_events_name ON events(name);
CREATE TABLE IF NOT EXISTS errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    path TEXT NOT NULL,
    method TEXT NOT NULL,
    message TEXT NOT NULL,
    traceback TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_errors_created ON errors(created_at);
"""

_init_lock = threading.Lock()
_initialized_paths: set[str] = set()


def init_db() -> None:
    target = get_db_path()
    if target in _initialized_paths:
        return
    with _init_lock:
        if target in _initialized_paths:
            return
        with open_db(target) as conn:
            conn.executescript(_ANALYTICS_SCHEMA)
        _initialized_paths.add(target)


def _ensure_init() -> None:
    init_db()


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _truncate(value: Any, limit: int) -> str:
    text = str(value or "")
    return text if len(text) <= limit else text[:limit] + "...[truncated]"


def record_event(
    user_id: Optional[int],
    kind: str,
    name: str,
    meta: Optional[Dict[str, Any]] = None,
) -> None:
    """Store one event. Never raises: analytics cannot break a user flow."""
    try:
        _ensure_init()
        payload = json.dumps(meta, ensure_ascii=False, default=str)[:2000] if meta else None
        with open_db() as conn:
            conn.execute(
                "INSERT INTO events (user_id, kind, name, meta, created_at) VALUES (?, ?, ?, ?, ?)",
                (
                    int(user_id) if user_id is not None else None,
                    _truncate(kind, 40),
                    _truncate(name, 120),
                    payload,
                    _iso(_utc_now()),
                ),
            )
    except (sqlite3.Error, OSError) as exc:  # pragma: no cover - defensive
        logger.warning("could not record analytics event: %s", type(exc).__name__)


def record_error(
    user_id: Optional[int],
    path: str,
    method: str,
    message: str,
    traceback_text: Optional[str],
) -> None:
    """Store one unhandled exception. Callers must still return an error response."""
    try:
        _ensure_init()
        with open_db() as conn:
            conn.execute(
                "INSERT INTO errors (user_id, path, method, message, traceback, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    int(user_id) if user_id is not None else None,
                    _truncate(path, 500),
                    _truncate(method, 16),
                    _truncate(message, 1000),
                    _truncate(traceback_text, 8000) if traceback_text else None,
                    _iso(_utc_now()),
                ),
            )
    except (sqlite3.Error, OSError) as exc:  # pragma: no cover - defensive
        logger.warning("could not record analytics error: %s", type(exc).__name__)


def total_events() -> int:
    _ensure_init()
    with open_db() as conn:
        row = conn.execute("SELECT COUNT(*) AS total FROM events").fetchone()
    return int(row["total"]) if row else 0


def registrations_per_day(days: int = 14) -> List[Tuple[str, int]]:
    """One row per calendar day (UTC), including days with zero registrations."""
    horizon = max(1, min(int(days), 365))
    end = _utc_now().date()
    start = end - timedelta(days=horizon - 1)
    _ensure_init()
    with open_db() as conn:
        rows = conn.execute(
            "SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS total FROM users "
            "WHERE created_at >= ? GROUP BY day",
            (start.strftime("%Y-%m-%dT00:00:00Z"),),
        ).fetchall()
    counts = {str(row["day"]): int(row["total"]) for row in rows}
    return [
        (
            (start + timedelta(days=offset)).strftime("%Y-%m-%d"),
            counts.get((start + timedelta(days=offset)).strftime("%Y-%m-%d"), 0),
        )
        for offset in range(horizon)
    ]


def active_users_since(days: int = 7) -> int:
    cutoff = _iso(_utc_now() - timedelta(days=max(1, int(days))))
    _ensure_init()
    with open_db() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS total FROM users WHERE last_login IS NOT NULL AND last_login >= ?",
            (cutoff,),
        ).fetchone()
    return int(row["total"]) if row else 0


def top_events(days: int = 7, limit: int = 10) -> List[Tuple[str, int]]:
    cutoff = _iso(_utc_now() - timedelta(days=max(1, int(days))))
    _ensure_init()
    with open_db() as conn:
        rows = conn.execute(
            "SELECT name, COUNT(*) AS total FROM events WHERE created_at >= ? "
            "GROUP BY name ORDER BY total DESC, name ASC LIMIT ?",
            (cutoff, max(1, min(int(limit), 100))),
        ).fetchall()
    return [(str(row["name"]), int(row["total"])) for row in rows]


def recent_errors(limit: int = 20) -> List[Dict[str, Any]]:
    _ensure_init()
    with open_db() as conn:
        rows = conn.execute(
            "SELECT id, user_id, path, method, message, traceback, created_at "
            "FROM errors ORDER BY id DESC LIMIT ?",
            (max(1, min(int(limit), 200)),),
        ).fetchall()
    return [
        {
            "id": int(row["id"]),
            "user_id": row["user_id"],
            "path": str(row["path"]),
            "method": str(row["method"]),
            "message": str(row["message"]),
            "traceback": row["traceback"],
            "created_at": str(row["created_at"]),
        }
        for row in rows
    ]


def platform_counts(days: int = 7) -> List[Tuple[str, int]]:
    """Accepted tasks per source platform for the last days.

    The platform is read from the job/start event payload, so this never touches
    the media folders. Unknown or missing values are skipped on purpose.
    """
    init_db()
    since = _iso(_utc_now() - timedelta(days=days))
    counts: Dict[str, int] = {}
    with open_db() as conn:
        rows = conn.execute(
            "SELECT meta FROM events WHERE kind = 'job' AND name = 'start' AND created_at >= ?",
            (since,),
        ).fetchall()
    for row in rows:
        try:
            meta = json.loads(row["meta"] or "{}")
        except (TypeError, ValueError):
            continue
        platform = meta.get("platform") if isinstance(meta, dict) else None
        if isinstance(platform, str) and platform:
            counts[platform] = counts.get(platform, 0) + 1
    return sorted(counts.items(), key=lambda item: (-item[1], item[0]))


def dashboard(days: int = 14, error_limit: int = 20) -> Dict[str, Any]:
    """Everything the admin page needs in one call."""
    return {
        "total_users": count_users(),
        "active_7d": active_users_since(7),
        "registrations": registrations_per_day(days),
        "top_events": top_events(7, 10),
        "platforms": platform_counts(7),
        "errors": recent_errors(error_limit),
    }
