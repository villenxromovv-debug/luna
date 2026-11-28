# Copyright (C) 2026 Miqdad
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# This file is part of Luna. See LICENSE and NOTICE at the repository root.
"""Per-user daily task quotas.

The analytics events table is the only counter: every accepted task start is
recorded there as one ``job/start`` event, so there is no second ledger to keep
in sync. When ``KLYPIX_DAILY_TASKS`` is unset or zero the module is a no-op.
"""

from __future__ import annotations

import logging
import os
import threading
from datetime import datetime, timedelta, timezone
from typing import Optional

from . import analytics
from .accounts import open_db

logger = logging.getLogger(__name__)

ENV_DAILY_TASKS = "KLYPIX_DAILY_TASKS"

# Event names are part of the storage contract: the counter below depends on them.
TASK_EVENT_KIND = "job"
TASK_EVENT_NAME = "start"
REFUSAL_EVENT_KIND = "quota"
REFUSAL_EVENT_NAME = "refused"

_RESERVE_LOCK = threading.Lock()


class QuotaExceeded(Exception):
    """The signed-in user has spent today's task budget."""

    def __init__(self, message: str, limit: int, reset_at: datetime) -> None:
        super().__init__(message)
        self.limit = limit
        self.reset_at = reset_at


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _day_start(moment: datetime) -> datetime:
    return moment.replace(hour=0, minute=0, second=0, microsecond=0)


def _iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _next_reset(moment: datetime) -> datetime:
    return _day_start(moment) + timedelta(days=1)


def _tasks_word(amount: int) -> str:
    if amount % 100 in (11, 12, 13, 14):
        return "задач"
    if amount % 10 == 1:
        return "задача"
    if amount % 10 in (2, 3, 4):
        return "задачи"
    return "задач"


def daily_limit() -> Optional[int]:
    """Return the configured daily budget, or None when unlimited.

    A malformed value is treated as unlimited and logged: a typo in the
    environment must not lock every signed-in user out of task creation.
    """
    raw = (os.getenv(ENV_DAILY_TASKS) or "").strip()
    if not raw:
        return None
    try:
        value = int(raw)
    except ValueError:
        logger.warning("%s is not an integer; daily task quota is unlimited", ENV_DAILY_TASKS)
        return None
    return value if value > 0 else None


def used_today(user_id: int, now: Optional[datetime] = None) -> int:
    """Count accepted task starts for one user in the current UTC calendar day."""
    moment = now or _utc_now()
    start = _day_start(moment)
    end = start + timedelta(days=1)
    analytics.init_db()
    with open_db() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS total FROM events "
            "WHERE user_id = ? AND kind = ? AND name = ? AND created_at >= ? AND created_at < ?",
            (int(user_id), TASK_EVENT_KIND, TASK_EVENT_NAME, _iso(start), _iso(end)),
        ).fetchone()
    return int(row["total"]) if row else 0


def remaining(user_id: Optional[int], now: Optional[datetime] = None) -> Optional[int]:
    """Tasks left today, or None when quotas are off (or there is no user)."""
    limit = daily_limit()
    if limit is None or user_id is None:
        return None
    return max(0, limit - used_today(user_id, now))


def check_quota(user_id: Optional[int], now: Optional[datetime] = None) -> None:
    """Raise QuotaExceeded when the user has no task left today.

    Disabled quotas and anonymous callers always pass. A broken analytics
    database fails open: it must not stop local media processing.
    """
    limit = daily_limit()
    if limit is None or user_id is None:
        return
    moment = now or _utc_now()
    try:
        used = used_today(user_id, moment)
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning("could not read daily quota usage: %s", type(exc).__name__)
        return
    if used < limit:
        return
    reset_at = _next_reset(moment)
    message = (
        f"Дневной лимит задач исчерпан: {limit} {_tasks_word(limit)} в сутки. "
        f"Новый лимит откроется {reset_at.strftime('%d.%m.%Y')} в 00:00 UTC."
    )
    raise QuotaExceeded(message, limit, reset_at)


def record_task_start(user_id: int, action: str, platform: Optional[str] = None) -> None:
    """Count one accepted task for today's quota."""
    meta: dict = {"action": action}
    if platform:
        meta["platform"] = platform
    analytics.record_event(user_id, TASK_EVENT_KIND, TASK_EVENT_NAME, meta)


def reserve_task(
    user_id: int,
    action: str,
    now: Optional[datetime] = None,
    platform: Optional[str] = None,
) -> None:
    """Check the quota and record the task start under one lock.

    The lock closes the in-process race where two simultaneous requests both
    pass the check before either event is written.
    """
    with _RESERVE_LOCK:
        check_quota(user_id, now)
        record_task_start(user_id, action, platform)


def record_refusal(user_id: int, limit: int) -> None:
    """Keep a record of a rejected task, so quotas are visible in analytics."""
    analytics.record_event(user_id, REFUSAL_EVENT_KIND, REFUSAL_EVENT_NAME, {"limit": limit})
