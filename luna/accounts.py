# Copyright (C) 2026 Miqdad
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# This file is part of Luna. See LICENSE and NOTICE at the repository root.
"""Users, sessions and external login providers for Luna.

Everything here is standard library only: SQLite for storage, ``hashlib.scrypt``
for passwords and ``hmac`` for comparisons and Telegram signatures. No secret is
ever written to a log line; tokens are stored only as salted SHA-256 digests.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import html
import json
import logging
import os
import re
import secrets
import sqlite3
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Mapping, Optional, Tuple

logger = logging.getLogger(__name__)

PACKAGE_DIR = os.path.dirname(os.path.abspath(__file__))
BASE_DIR = os.path.dirname(PACKAGE_DIR)


def _data_dir() -> str:
    """Same data directory as app.py, without importing the (heavy) application."""
    if getattr(sys, "frozen", False):
        return os.environ.get("LUNA_DATA_DIR") or os.path.join(
            os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "Luna"
        )
    return os.environ.get("LUNA_DATA_DIR") or BASE_DIR


DATA_DIR = _data_dir()

SESSION_COOKIE = "klypix_session"
OAUTH_STATE_COOKIE = "klypix_oauth_state"
SESSION_MAX_AGE = 30 * 24 * 60 * 60
OAUTH_STATE_MAX_AGE = 10 * 60
TELEGRAM_AUTH_MAX_AGE = 24 * 60 * 60
RATE_LIMIT_WINDOW = 15 * 60
RATE_LIMIT_MAX_FAILURES = 10

SCRYPT_N = 2 ** 14
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_DKLEN = 32

_EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,63}$")
_USERS_SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT,
    provider TEXT NOT NULL DEFAULT 'local',
    provider_id TEXT,
    created_at TEXT NOT NULL,
    last_login TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_provider
    ON users(provider, provider_id) WHERE provider_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS ix_sessions_expires ON sessions(expires_at);
"""

_init_lock = threading.Lock()
_initialized_paths: set[str] = set()
_write_lock = threading.Lock()
_dummy_hash_lock = threading.Lock()
_dummy_hash: Optional[str] = None


class AccountsError(Exception):
    """Base class for problems that are safe to show to a person."""


class DuplicateUser(AccountsError):
    """The e-mail is already registered."""


class ProviderError(AccountsError):
    """A provider payload is missing, expired or invalid."""


class ProviderConflict(AccountsError):
    """A provider login points at an e-mail that already has a local account."""


@dataclass(frozen=True)
class User:
    id: int
    email: str
    provider: str
    provider_id: Optional[str]
    created_at: str
    last_login: Optional[str]


def get_db_path() -> str:
    """Location of the SQLite file. ``KLYPIX_DB_PATH`` wins for tests and deploys."""
    configured = (os.environ.get("KLYPIX_DB_PATH") or "").strip()
    if configured:
        return os.path.abspath(configured)
    return os.path.join(DATA_DIR, "data", "klypix.db")


def connect(path: Optional[str] = None) -> sqlite3.Connection:
    """Open the shared database with WAL so the app and admin reads do not block."""
    target = path or get_db_path()
    parent = os.path.dirname(target)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(target, timeout=10.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        conn.execute("PRAGMA journal_mode = WAL")
    except sqlite3.DatabaseError:
        # Some network filesystems refuse WAL; the default journal still works.
        logger.debug("SQLite WAL is unavailable for %s", target)
    return conn


@contextmanager
def open_db(path: Optional[str] = None):
    """Transaction scope that also closes the connection.

    sqlite3's connection context manager commits or rolls back but never closes,
    and Windows keeps the database file locked until the handle is released.
    """
    conn = connect(path)
    try:
        with conn:
            yield conn
    finally:
        conn.close()


def init_db() -> None:
    """Create the users and sessions tables once per database file."""
    target = get_db_path()
    if target in _initialized_paths:
        return
    with _init_lock:
        if target in _initialized_paths:
            return
        with open_db(target) as conn:
            conn.executescript(_USERS_SCHEMA)
        _initialized_paths.add(target)


def _ensure_init() -> None:
    init_db()


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


def _secret_bytes() -> bytes:
    """Server-side pepper for session digests; cookie signing itself is not used."""
    raw = os.environ.get("KLYPIX_SECRET") or ""
    if not raw:
        raw = "klypix-development-secret"
    return raw.encode("utf-8")


def normalize_email(email: str) -> str:
    return (email or "").strip()


def valid_email(email: str) -> bool:
    cleaned = normalize_email(email)
    return len(cleaned) <= 254 and bool(_EMAIL_RE.match(cleaned))


def hash_password(password: str) -> str:
    """Return ``scrypt$n$r$p$salt$hash`` with a fresh 16-byte salt."""
    if not isinstance(password, str) or not password:
        raise ValueError("password must be a non-empty string")
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        dklen=SCRYPT_DKLEN,
    )
    return "scrypt${}${}${}${}${}".format(
        SCRYPT_N,
        SCRYPT_R,
        SCRYPT_P,
        base64.b64encode(salt).decode("ascii"),
        base64.b64encode(digest).decode("ascii"),
    )


def verify_password(password: str, stored: Optional[str]) -> bool:
    """Constant-time password check; malformed stored values simply fail."""
    if not password or not stored:
        return False
    try:
        algorithm, n_raw, r_raw, p_raw, salt_raw, hash_raw = stored.split("$")
        if algorithm != "scrypt":
            return False
        n, r, p = int(n_raw), int(r_raw), int(p_raw)
        # Reject pathological parameters from a corrupted database before hashing.
        if not (2 ** 12 <= n <= 2 ** 17) or r < 1 or r > 32 or p < 1 or p > 16:
            return False
        salt = base64.b64decode(salt_raw.encode("ascii"), validate=True)
        expected = base64.b64decode(hash_raw.encode("ascii"), validate=True)
        actual = hashlib.scrypt(
            password.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=len(expected)
        )
    except (ValueError, TypeError, binascii.Error):
        return False
    return hmac.compare_digest(actual, expected)


def _dummy_password_hash() -> str:
    """A real hash used for unknown e-mails so timing does not reveal accounts."""
    global _dummy_hash
    if _dummy_hash is None:
        with _dummy_hash_lock:
            if _dummy_hash is None:
                _dummy_hash = hash_password(secrets.token_urlsafe(24))
    return _dummy_hash


def _row_to_user(row: sqlite3.Row) -> User:
    return User(
        id=int(row["id"]),
        email=str(row["email"]),
        provider=str(row["provider"]),
        provider_id=row["provider_id"],
        created_at=str(row["created_at"]),
        last_login=row["last_login"],
    )


_USER_COLUMNS = "id, email, provider, provider_id, created_at, last_login"


def count_users() -> int:
    _ensure_init()
    with open_db() as conn:
        row = conn.execute("SELECT COUNT(*) AS total FROM users").fetchone()
    return int(row["total"]) if row else 0


def first_user_id() -> Optional[int]:
    _ensure_init()
    with open_db() as conn:
        row = conn.execute("SELECT MIN(id) AS first_id FROM users").fetchone()
    return int(row["first_id"]) if row and row["first_id"] is not None else None


def get_user_by_id(user_id: int) -> Optional[User]:
    _ensure_init()
    with open_db() as conn:
        row = conn.execute(
            f"SELECT {_USER_COLUMNS} FROM users WHERE id = ?", (int(user_id),)
        ).fetchone()
    return _row_to_user(row) if row else None


def get_user_by_email(email: str) -> Optional[User]:
    _ensure_init()
    with open_db() as conn:
        row = conn.execute(
            f"SELECT {_USER_COLUMNS} FROM users WHERE email = ? COLLATE NOCASE",
            (normalize_email(email),),
        ).fetchone()
    return _row_to_user(row) if row else None


def get_user_by_provider(provider: str, provider_id: str) -> Optional[User]:
    _ensure_init()
    with open_db() as conn:
        row = conn.execute(
            f"SELECT {_USER_COLUMNS} FROM users WHERE provider = ? AND provider_id = ?",
            (provider, str(provider_id)),
        ).fetchone()
    return _row_to_user(row) if row else None


def create_user(
    email: str,
    password: Optional[str] = None,
    provider: str = "local",
    provider_id: Optional[str] = None,
) -> User:
    """Insert a user. Raises ``DuplicateUser`` on a case-insensitive e-mail clash."""
    cleaned = normalize_email(email)
    if not valid_email(cleaned):
        raise ValueError("invalid e-mail address")
    if provider not in ("local", "telegram", "google"):
        raise ValueError("unsupported provider")
    if provider == "local" and not password:
        raise ValueError("a local account needs a password")
    password_hash = hash_password(password) if password else None
    now = _iso(_utc_now())
    with _write_lock:
        _ensure_init()
        with open_db() as conn:
            try:
                cursor = conn.execute(
                    "INSERT INTO users (email, password_hash, provider, provider_id, created_at) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (cleaned, password_hash, provider, str(provider_id) if provider_id else None, now),
                )
                user_id = int(cursor.lastrowid)
            except sqlite3.IntegrityError as exc:
                raise DuplicateUser("Р В РЎвЂ™Р В РЎвЂќР В РЎвЂќР В Р’В°Р РЋРЎвЂњР В Р вЂ¦Р РЋРІР‚С™ Р РЋР С“ Р РЋРІР‚С™Р В Р’В°Р В РЎвЂќР В РЎвЂўР В РІвЂћвЂ“ Р В РЎвЂ”Р В РЎвЂўР РЋРІР‚РЋР РЋРІР‚С™Р В РЎвЂўР В РІвЂћвЂ“ Р РЋРЎвЂњР В Р’В¶Р В Р’Вµ Р РЋР С“Р РЋРЎвЂњР РЋРІР‚В°Р В Р’ВµР РЋР С“Р РЋРІР‚С™Р В Р вЂ Р РЋРЎвЂњР В Р’ВµР РЋРІР‚С™.") from exc
    user = get_user_by_id(user_id)
    if user is None:  # pragma: no cover - only if the row disappeared between calls
        raise AccountsError("Р В РЎСљР В Р’Вµ Р РЋРЎвЂњР В РўвЂР В Р’В°Р В Р’В»Р В РЎвЂўР РЋР С“Р РЋР Р‰ Р РЋР С“Р В РЎвЂўР В Р’В·Р В РўвЂР В Р’В°Р РЋРІР‚С™Р РЋР Р‰ Р В Р’В°Р В РЎвЂќР В РЎвЂќР В Р’В°Р РЋРЎвЂњР В Р вЂ¦Р РЋРІР‚С™.")
    return user


def authenticate(email: str, password: str) -> Optional[User]:
    """Verify a local password. Always spends one scrypt call, even for unknown e-mails."""
    _ensure_init()
    row = None
    if valid_email(email):
        with open_db() as conn:
            row = conn.execute(
                f"SELECT {_USER_COLUMNS}, password_hash FROM users "
                "WHERE email = ? COLLATE NOCASE",
                (normalize_email(email),),
            ).fetchone()
    stored = row["password_hash"] if row else None
    ok = verify_password(password, stored or _dummy_password_hash())
    if not ok or row is None:
        return None
    return _row_to_user(row)


def mark_login(user_id: int) -> None:
    _ensure_init()
    with open_db() as conn:
        conn.execute(
            "UPDATE users SET last_login = ? WHERE id = ?",
            (_iso(_utc_now()), int(user_id)),
        )


def admin_emails() -> set[str]:
    raw = os.environ.get("KLYPIX_ADMIN_EMAILS", "")
    return {
        normalize_email(item).lower()
        for item in raw.split(",")
        if normalize_email(item)
    }


def user_is_admin(user: Optional[User]) -> bool:
    """First registered user, or any address listed in ``KLYPIX_ADMIN_EMAILS``."""
    if user is None:
        return False
    if user.email.lower() in admin_emails():
        return True
    return first_user_id() == user.id


def link_provider_user(
    provider: str,
    provider_id: str,
    email: str,
    display_name: Optional[str] = None,
) -> User:
    """Find or create the account behind a Telegram/Google identity.

    An existing password account with the same e-mail is never taken over: the
    person has to log in locally first. ``display_name`` is accepted for future
    profile fields and deliberately not stored yet.
    """
    del display_name  # reserved for a future profile column
    if provider not in ("telegram", "google"):
        raise ProviderError("Р В РЎСљР В Р’ВµР В РЎвЂР В Р’В·Р В Р вЂ Р В Р’ВµР РЋР С“Р РЋРІР‚С™Р В Р вЂ¦Р РЋРІР‚в„–Р В РІвЂћвЂ“ Р В РЎвЂ”Р РЋР вЂљР В РЎвЂўР В Р вЂ Р В Р’В°Р В РІвЂћвЂ“Р В РўвЂР В Р’ВµР РЋР вЂљ Р В Р вЂ Р РЋРІР‚В¦Р В РЎвЂўР В РўвЂР В Р’В°.")
    _ensure_init()
    existing = get_user_by_provider(provider, str(provider_id))
    if existing is not None:
        return existing

    cleaned = normalize_email(email)
    if not cleaned:
        if provider == "telegram":
            cleaned = f"telegram-{provider_id}@users.klypix.local"
        else:
            raise ProviderError("Google Р В Р вЂ¦Р В Р’Вµ Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» Р В Р’В°Р В РўвЂР РЋР вЂљР В Р’ВµР РЋР С“ Р В РЎвЂ”Р В РЎвЂўР РЋРІР‚РЋР РЋРІР‚С™Р РЋРІР‚в„–.")
    if not valid_email(cleaned):
        raise ProviderError("Р В РЎСџР РЋР вЂљР В РЎвЂўР В Р вЂ Р В Р’В°Р В РІвЂћвЂ“Р В РўвЂР В Р’ВµР РЋР вЂљ Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» Р В Р вЂ¦Р В Р’ВµР В РЎвЂќР В РЎвЂўР РЋР вЂљР РЋР вЂљР В Р’ВµР В РЎвЂќР РЋРІР‚С™Р В Р вЂ¦Р РЋРІР‚в„–Р В РІвЂћвЂ“ Р В Р’В°Р В РўвЂР РЋР вЂљР В Р’ВµР РЋР С“ Р В РЎвЂ”Р В РЎвЂўР РЋРІР‚РЋР РЋРІР‚С™Р РЋРІР‚в„–.")

    other = get_user_by_email(cleaned)
    if other is not None:
        logger.warning(
            "provider login refused: provider=%s conflicts with existing account id=%s",
            provider,
            other.id,
        )
        raise ProviderConflict(
            "Р В РЎвЂ™Р В РЎвЂќР В РЎвЂќР В Р’В°Р РЋРЎвЂњР В Р вЂ¦Р РЋРІР‚С™ Р РЋР С“ Р РЋР РЉР РЋРІР‚С™Р В РЎвЂўР В РІвЂћвЂ“ Р В РЎвЂ”Р В РЎвЂўР РЋРІР‚РЋР РЋРІР‚С™Р В РЎвЂўР В РІвЂћвЂ“ Р РЋРЎвЂњР В Р’В¶Р В Р’Вµ Р В Р’В·Р В Р’В°Р РЋР вЂљР В Р’ВµР В РЎвЂ“Р В РЎвЂР РЋР С“Р РЋРІР‚С™Р РЋР вЂљР В РЎвЂР РЋР вЂљР В РЎвЂўР В Р вЂ Р В Р’В°Р В Р вЂ¦. Р В РІР‚в„ўР В РЎвЂўР В РІвЂћвЂ“Р В РўвЂР В РЎвЂР РЋРІР‚С™Р В Р’Вµ Р РЋР С“ Р В РЎвЂ”Р В Р’В°Р РЋР вЂљР В РЎвЂўР В Р’В»Р В Р’ВµР В РЎВ."
        )

    try:
        return create_user(cleaned, password=None, provider=provider, provider_id=str(provider_id))
    except DuplicateUser as exc:
        # A concurrent request may have created the same provider identity.
        retry = get_user_by_provider(provider, str(provider_id))
        if retry is not None:
            return retry
        logger.warning("provider login refused: provider=%s duplicate e-mail", provider)
        raise ProviderConflict(
            "Р В РЎвЂ™Р В РЎвЂќР В РЎвЂќР В Р’В°Р РЋРЎвЂњР В Р вЂ¦Р РЋРІР‚С™ Р РЋР С“ Р РЋР РЉР РЋРІР‚С™Р В РЎвЂўР В РІвЂћвЂ“ Р В РЎвЂ”Р В РЎвЂўР РЋРІР‚РЋР РЋРІР‚С™Р В РЎвЂўР В РІвЂћвЂ“ Р РЋРЎвЂњР В Р’В¶Р В Р’Вµ Р В Р’В·Р В Р’В°Р РЋР вЂљР В Р’ВµР В РЎвЂ“Р В РЎвЂР РЋР С“Р РЋРІР‚С™Р РЋР вЂљР В РЎвЂР РЋР вЂљР В РЎвЂўР В Р вЂ Р В Р’В°Р В Р вЂ¦. Р В РІР‚в„ўР В РЎвЂўР В РІвЂћвЂ“Р В РўвЂР В РЎвЂР РЋРІР‚С™Р В Р’Вµ Р РЋР С“ Р В РЎвЂ”Р В Р’В°Р РЋР вЂљР В РЎвЂўР В Р’В»Р В Р’ВµР В РЎВ."
        ) from exc


# --- Sessions ---------------------------------------------------------------


def _token_hash(token: str) -> str:
    return hashlib.sha256(_secret_bytes() + b"|" + token.encode("utf-8")).hexdigest()


def create_session(user_id: int) -> str:
    """Return the raw token; only its peppered SHA-256 digest is persisted."""
    token = secrets.token_urlsafe(32)  # 32 random bytes
    now = _utc_now()
    _ensure_init()
    with open_db() as conn:
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) "
            "VALUES (?, ?, ?, ?)",
            (
                _token_hash(token),
                int(user_id),
                _iso(now),
                _iso(now + timedelta(seconds=SESSION_MAX_AGE)),
            ),
        )
    return token


def get_session_user(token: Optional[str]) -> Optional[User]:
    if not token:
        return None
    _ensure_init()
    token_digest = _token_hash(token)
    with open_db() as conn:
        row = conn.execute(
            f"SELECT u.{_USER_COLUMNS.replace(', ', ', u.')}, s.expires_at "
            "FROM sessions s JOIN users u ON u.id = s.user_id "
            "WHERE s.token_hash = ?",
            (token_digest,),
        ).fetchone()
        if row is None:
            return None
        if str(row["expires_at"]) <= _iso(_utc_now()):
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_digest,))
            return None
    return _row_to_user(row)


def delete_session(token: Optional[str]) -> None:
    if not token:
        return
    _ensure_init()
    with open_db() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(token),))


def purge_expired_sessions() -> int:
    _ensure_init()
    with open_db() as conn:
        cursor = conn.execute("DELETE FROM sessions WHERE expires_at <= ?", (_iso(_utc_now()),))
    return int(cursor.rowcount or 0)


def request_is_https(request: Any) -> bool:
    """Secure cookies behind a TLS proxy, based on the scheme or X-Forwarded-Proto."""
    try:
        if request.url.scheme == "https":
            return True
    except Exception:
        pass
    forwarded = str(request.headers.get("x-forwarded-proto") or "")
    return forwarded.split(",")[0].strip().lower() == "https"


def set_session_cookie(response: Any, token: str, secure: bool) -> None:
    response.set_cookie(
        key=SESSION_COOKIE,
        value=token,
        max_age=SESSION_MAX_AGE,
        httponly=True,
        samesite="lax",
        secure=bool(secure),
        path="/",
    )


def clear_session_cookie(response: Any) -> None:
    response.delete_cookie(key=SESSION_COOKIE, path="/")


def set_oauth_state_cookie(response: Any, value: str, secure: bool) -> None:
    response.set_cookie(
        key=OAUTH_STATE_COOKIE,
        value=value,
        max_age=OAUTH_STATE_MAX_AGE,
        httponly=True,
        samesite="lax",
        secure=bool(secure),
        path="/",
    )


def clear_oauth_state_cookie(response: Any) -> None:
    response.delete_cookie(key=OAUTH_STATE_COOKIE, path="/")


def new_oauth_state(next_path: str) -> Tuple[str, str]:
    """Return the state token and the cookie payload carrying it plus ``next``."""
    state = secrets.token_urlsafe(24)
    return state, f"{state}|{next_path or '/app'}"


def checked_oauth_next(cookie_value: Optional[str], received_state: str) -> Optional[str]:
    """Validate the state round-trip and return the stored ``next`` path."""
    if not cookie_value or not received_state:
        return None
    state, separator, next_path = cookie_value.partition("|")
    if not separator or not hmac.compare_digest(state, received_state):
        return None
    return next_path


# --- Rate limiting ----------------------------------------------------------
# In-memory and per-process on purpose for now: Luna runs as one uvicorn worker.
# A multi-worker deployment needs a shared store (SQLite table or Redis).

_failed_attempts: Dict[str, List[float]] = {}
_attempts_lock = threading.Lock()


def _rate_key(email: str) -> str:
    return normalize_email(email).lower()


def _prune_attempts(key: str, now: float) -> List[float]:
    attempts = [stamp for stamp in _failed_attempts.get(key, []) if now - stamp < RATE_LIMIT_WINDOW]
    if attempts:
        _failed_attempts[key] = attempts
    else:
        _failed_attempts.pop(key, None)
    return attempts


def auth_rate_limited(email: str, now: Optional[float] = None) -> bool:
    moment = now if now is not None else datetime.now(timezone.utc).timestamp()
    key = _rate_key(email)
    with _attempts_lock:
        return len(_prune_attempts(key, moment)) >= RATE_LIMIT_MAX_FAILURES


def record_auth_failure(email: str, now: Optional[float] = None) -> None:
    moment = now if now is not None else datetime.now(timezone.utc).timestamp()
    key = _rate_key(email)
    with _attempts_lock:
        attempts = _prune_attempts(key, moment)
        attempts.append(moment)
        _failed_attempts[key] = attempts


def clear_auth_failures(email: str) -> None:
    with _attempts_lock:
        _failed_attempts.pop(_rate_key(email), None)


def reset_rate_limiter() -> None:
    """Test hook; production code never needs it."""
    with _attempts_lock:
        _failed_attempts.clear()


# --- Telegram Login Widget --------------------------------------------------


def telegram_token() -> str:
    return (os.environ.get("KLYPIX_TELEGRAM_TOKEN") or "").strip()


def telegram_bot_username() -> str:
    return (os.environ.get("KLYPIX_TELEGRAM_BOT") or "").strip()


def telegram_configured() -> bool:
    return bool(telegram_token() and telegram_bot_username())


_TELEGRAM_FIELDS = frozenset(
    {"id", "first_name", "last_name", "username", "photo_url", "auth_date", "hash"}
)


def verify_telegram_login(
    payload: Mapping[str, Any], now: Optional[int] = None
) -> Dict[str, str]:
    """Validate the widget signature and 24-hour freshness. Returns a clean dict."""
    token = telegram_token()
    if not token:
        raise ProviderError("Р В РІР‚в„ўР РЋРІР‚В¦Р В РЎвЂўР В РўвЂ Р РЋРІР‚РЋР В Р’ВµР РЋР вЂљР В Р’ВµР В Р’В· Telegram Р В Р вЂ¦Р В Р’Вµ Р В Р вЂ¦Р В Р’В°Р РЋР С“Р РЋРІР‚С™Р РЋР вЂљР В РЎвЂўР В Р’ВµР В Р вЂ¦.")
    received_hash = str(payload.get("hash") or "").strip()
    if not received_hash:
        raise ProviderError("Telegram Р В Р вЂ¦Р В Р’Вµ Р В РЎвЂ”Р В Р’ВµР РЋР вЂљР В Р’ВµР В РўвЂР В Р’В°Р В Р’В» Р В РЎвЂ”Р В РЎвЂўР В РўвЂР В РЎвЂ”Р В РЎвЂР РЋР С“Р РЋР Р‰ Р В Р вЂ Р РЋРІР‚В¦Р В РЎвЂўР В РўвЂР В Р’В°.")
    data = {key: str(value) for key, value in payload.items() if key in _TELEGRAM_FIELDS}
    check_string = "\n".join(f"{key}={data[key]}" for key in sorted(data) if key != "hash")
    secret_key = hashlib.sha256(token.encode("utf-8")).digest()
    expected = hmac.new(secret_key, check_string.encode("utf-8"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, received_hash.lower()):
        raise ProviderError("Р В РЎСљР В Р’Вµ Р РЋРЎвЂњР В РўвЂР В Р’В°Р В Р’В»Р В РЎвЂўР РЋР С“Р РЋР Р‰ Р В РЎвЂ”Р РЋР вЂљР В РЎвЂўР В Р вЂ Р В Р’ВµР РЋР вЂљР В РЎвЂР РЋРІР‚С™Р РЋР Р‰ Р В РЎвЂ”Р В РЎвЂўР В РўвЂР В РЎвЂ”Р В РЎвЂР РЋР С“Р РЋР Р‰ Telegram.")
    try:
        auth_date = int(data.get("auth_date") or "0")
    except ValueError as exc:
        raise ProviderError("Telegram Р В РЎвЂ”Р В Р’ВµР РЋР вЂљР В Р’ВµР В РўвЂР В Р’В°Р В Р’В» Р В Р вЂ¦Р В Р’ВµР В РЎвЂќР В РЎвЂўР РЋР вЂљР РЋР вЂљР В Р’ВµР В РЎвЂќР РЋРІР‚С™Р В Р вЂ¦Р РЋРЎвЂњР РЋР вЂ№ Р В РўвЂР В Р’В°Р РЋРІР‚С™Р РЋРЎвЂњ Р В Р вЂ Р РЋРІР‚В¦Р В РЎвЂўР В РўвЂР В Р’В°.") from exc
    moment = now if now is not None else int(_utc_now().timestamp())
    if auth_date <= 0 or moment - auth_date > TELEGRAM_AUTH_MAX_AGE:
        raise ProviderError("Р В Р Р‹Р РЋР вЂљР В РЎвЂўР В РЎвЂќ Р В РўвЂР В Р’ВµР В РІвЂћвЂ“Р РЋР С“Р РЋРІР‚С™Р В Р вЂ Р В РЎвЂР РЋР РЏ Р В Р вЂ Р РЋРІР‚В¦Р В РЎвЂўР В РўвЂР В Р’В° Р РЋРІР‚РЋР В Р’ВµР РЋР вЂљР В Р’ВµР В Р’В· Telegram Р В РЎвЂР РЋР С“Р РЋРІР‚С™Р РЋРІР‚ВР В РЎвЂќ.")
    if auth_date > moment + 300:
        raise ProviderError("Telegram Р В РЎвЂ”Р В Р’ВµР РЋР вЂљР В Р’ВµР В РўвЂР В Р’В°Р В Р’В» Р В РўвЂР В Р’В°Р РЋРІР‚С™Р РЋРЎвЂњ Р В Р вЂ Р РЋРІР‚В¦Р В РЎвЂўР В РўвЂР В Р’В° Р В РЎвЂР В Р’В· Р В Р’В±Р РЋРЎвЂњР В РўвЂР РЋРЎвЂњР РЋРІР‚В°Р В Р’ВµР В РЎвЂ“Р В РЎвЂў.")
    if not data.get("id"):
        raise ProviderError("Telegram Р В Р вЂ¦Р В Р’Вµ Р В РЎвЂ”Р В Р’ВµР РЋР вЂљР В Р’ВµР В РўвЂР В Р’В°Р В Р’В» Р В РЎвЂР В РўвЂР В Р’ВµР В Р вЂ¦Р РЋРІР‚С™Р В РЎвЂР РЋРІР‚С›Р В РЎвЂР В РЎвЂќР В Р’В°Р РЋРІР‚С™Р В РЎвЂўР РЋР вЂљ Р В РЎвЂ”Р В РЎвЂўР В Р’В»Р РЋР Р‰Р В Р’В·Р В РЎвЂўР В Р вЂ Р В Р’В°Р РЋРІР‚С™Р В Р’ВµР В Р’В»Р РЋР РЏ.")
    return data


# --- Google OAuth2 ----------------------------------------------------------


def google_client_id() -> str:
    return (os.environ.get("KLYPIX_GOOGLE_CLIENT_ID") or "").strip()


def google_client_secret() -> str:
    return (os.environ.get("KLYPIX_GOOGLE_CLIENT_SECRET") or "").strip()


def google_configured() -> bool:
    return bool(google_client_id() and google_client_secret())


def google_redirect_uri(base_url: str) -> str:
    return base_url.rstrip("/") + "/auth/google/callback"


def google_authorization_url(redirect_uri: str, state: str) -> str:
    params = {
        "client_id": google_client_id(),
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": "openid email profile",
        "state": state,
        "access_type": "online",
        "prompt": "select_account",
    }
    return "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode(params)


def decode_id_token(id_token: str) -> Dict[str, Any]:
    """Read the JWT payload without checking its signature.

    The token is received straight from Google's token endpoint over TLS in the
    code-exchange response, so the TLS channel is the trust anchor here. A full
    JWKS signature check would harden against a compromised token endpoint and is
    intentionally left as future work; aud/iss/exp and email_verified are checked.
    """
    parts = (id_token or "").split(".")
    if len(parts) < 2:
        raise ProviderError("Google Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» Р В Р вЂ¦Р В Р’ВµР В РЎвЂќР В РЎвЂўР РЋР вЂљР РЋР вЂљР В Р’ВµР В РЎвЂќР РЋРІР‚С™Р В Р вЂ¦Р РЋРІР‚в„–Р В РІвЂћвЂ“ id_token.")
    segment = parts[1]
    padding = "=" * (-len(segment) % 4)
    try:
        raw = base64.urlsafe_b64decode((segment + padding).encode("ascii"))
        claims = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ProviderError("Р В РЎСљР В Р’Вµ Р РЋРЎвЂњР В РўвЂР В Р’В°Р В Р’В»Р В РЎвЂўР РЋР С“Р РЋР Р‰ Р В РЎвЂ”Р РЋР вЂљР В РЎвЂўР РЋРІР‚РЋР В РЎвЂР РЋРІР‚С™Р В Р’В°Р РЋРІР‚С™Р РЋР Р‰ Р В РўвЂР В Р’В°Р В Р вЂ¦Р В Р вЂ¦Р РЋРІР‚в„–Р В Р’Вµ Google.") from exc
    if not isinstance(claims, dict):
        raise ProviderError("Google Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» Р В Р вЂ¦Р В Р’ВµР В РЎвЂќР В РЎвЂўР РЋР вЂљР РЋР вЂљР В Р’ВµР В РЎвЂќР РЋРІР‚С™Р В Р вЂ¦Р РЋРІР‚в„–Р В Р’Вµ Р В РўвЂР В Р’В°Р В Р вЂ¦Р В Р вЂ¦Р РЋРІР‚в„–Р В Р’Вµ.")
    return claims


def _google_claims_user(claims: Mapping[str, Any], now: Optional[int] = None) -> Tuple[str, str]:
    audience = claims.get("aud")
    client_id = google_client_id()
    audiences = audience if isinstance(audience, list) else [audience]
    if client_id not in audiences:
        raise ProviderError("Google Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» Р РЋРІР‚С™Р В РЎвЂўР В РЎвЂќР В Р’ВµР В Р вЂ¦ Р В РўвЂР В Р’В»Р РЋР РЏ Р В РўвЂР РЋР вЂљР РЋРЎвЂњР В РЎвЂ“Р В РЎвЂўР В РЎвЂ“Р В РЎвЂў Р В РЎвЂ”Р РЋР вЂљР В РЎвЂР В Р’В»Р В РЎвЂўР В Р’В¶Р В Р’ВµР В Р вЂ¦Р В РЎвЂР РЋР РЏ.")
    issuer = str(claims.get("iss") or "")
    if issuer not in ("accounts.google.com", "https://accounts.google.com"):
        raise ProviderError("Google Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» Р РЋРІР‚С™Р В РЎвЂўР В РЎвЂќР В Р’ВµР В Р вЂ¦ Р В РЎвЂўР РЋРІР‚С™ Р В Р вЂ¦Р В Р’ВµР В РЎвЂР В Р’В·Р В Р вЂ Р В Р’ВµР РЋР С“Р РЋРІР‚С™Р В Р вЂ¦Р В РЎвЂўР В РЎвЂ“Р В РЎвЂў Р В РЎвЂР В Р’В·Р В РўвЂР В Р’В°Р РЋРІР‚С™Р В Р’ВµР В Р’В»Р РЋР РЏ.")
    verified = claims.get("email_verified")
    if verified not in (True, "true", "True", 1):
        raise ProviderError("Р В РЎСџР В РЎвЂўР РЋРІР‚РЋР РЋРІР‚С™Р В Р’В° Google Р В Р вЂ¦Р В Р’Вµ Р В РЎвЂ”Р В РЎвЂўР В РўвЂР РЋРІР‚С™Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р’В¶Р В РўвЂР В Р’ВµР В Р вЂ¦Р В Р’В°.")
    email = normalize_email(str(claims.get("email") or ""))
    subject = str(claims.get("sub") or "")
    if not email or not subject:
        raise ProviderError("Google Р В Р вЂ¦Р В Р’Вµ Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» Р В РЎвЂ”Р В РЎвЂўР РЋРІР‚РЋР РЋРІР‚С™Р РЋРЎвЂњ Р В РЎвЂР В Р’В»Р В РЎвЂ Р В РЎвЂР В РўвЂР В Р’ВµР В Р вЂ¦Р РЋРІР‚С™Р В РЎвЂР РЋРІР‚С›Р В РЎвЂР В РЎвЂќР В Р’В°Р РЋРІР‚С™Р В РЎвЂўР РЋР вЂљ.")
    tries = claims.get("exp")
    moment = now if now is not None else int(_utc_now().timestamp())
    try:
        if int(tries) <= moment:
            raise ProviderError("Р В Р Р‹Р РЋР вЂљР В РЎвЂўР В РЎвЂќ Р В РўвЂР В Р’ВµР В РІвЂћвЂ“Р РЋР С“Р РЋРІР‚С™Р В Р вЂ Р В РЎвЂР РЋР РЏ Р РЋРІР‚С™Р В РЎвЂўР В РЎвЂќР В Р’ВµР В Р вЂ¦Р В Р’В° Google Р В РЎвЂР РЋР С“Р РЋРІР‚С™Р РЋРІР‚ВР В РЎвЂќ.")
    except (TypeError, ValueError):
        raise ProviderError("Google Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» Р В Р вЂ¦Р В Р’ВµР В РЎвЂќР В РЎвЂўР РЋР вЂљР РЋР вЂљР В Р’ВµР В РЎвЂќР РЋРІР‚С™Р В Р вЂ¦Р РЋРІР‚в„–Р В РІвЂћвЂ“ Р РЋР С“Р РЋР вЂљР В РЎвЂўР В РЎвЂќ Р В РўвЂР В Р’ВµР В РІвЂћвЂ“Р РЋР С“Р РЋРІР‚С™Р В Р вЂ Р В РЎвЂР РЋР РЏ Р РЋРІР‚С™Р В РЎвЂўР В РЎвЂќР В Р’ВµР В Р вЂ¦Р В Р’В°.")
    return subject, email


def exchange_google_code(code: str, redirect_uri: str) -> Tuple[str, str]:
    """Exchange a one-time code and return ``(provider_id, e-mail)``."""
    if not google_configured():
        raise ProviderError("Р В РІР‚в„ўР РЋРІР‚В¦Р В РЎвЂўР В РўвЂ Р РЋРІР‚РЋР В Р’ВµР РЋР вЂљР В Р’ВµР В Р’В· Google Р В Р вЂ¦Р В Р’Вµ Р В Р вЂ¦Р В Р’В°Р РЋР С“Р РЋРІР‚С™Р РЋР вЂљР В РЎвЂўР В Р’ВµР В Р вЂ¦.")
    body = urllib.parse.urlencode(
        {
            "code": code,
            "client_id": google_client_id(),
            "client_secret": google_client_secret(),
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
        }
    ).encode("utf-8")
    request = urllib.request.Request(
        "https://oauth2.googleapis.com/token",
        data=body,
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (urllib.error.URLError, urllib.error.HTTPError, ValueError, OSError) as exc:
        logger.warning("Google token exchange failed: %s", type(exc).__name__)
        raise ProviderError("Р В РЎСљР В Р’Вµ Р РЋРЎвЂњР В РўвЂР В Р’В°Р В Р’В»Р В РЎвЂўР РЋР С“Р РЋР Р‰ Р В Р’В·Р В Р’В°Р В Р вЂ Р В Р’ВµР РЋР вЂљР РЋРІвЂљВ¬Р В РЎвЂР РЋРІР‚С™Р РЋР Р‰ Р В Р вЂ Р РЋРІР‚В¦Р В РЎвЂўР В РўвЂ Р РЋРІР‚РЋР В Р’ВµР РЋР вЂљР В Р’ВµР В Р’В· Google.") from exc
    if not isinstance(payload, dict) or not payload.get("id_token"):
        logger.warning("Google token response had no id_token")
        raise ProviderError("Google Р В Р вЂ¦Р В Р’Вµ Р В Р вЂ Р В Р’ВµР РЋР вЂљР В Р вЂ¦Р РЋРЎвЂњР В Р’В» id_token.")
    claims = decode_id_token(str(payload["id_token"]))
    return _google_claims_user(claims)


# --- Providers UI -----------------------------------------------------------


def enabled_providers() -> List[str]:
    providers: List[str] = []
    if google_configured():
        providers.append("google")
    if telegram_configured():
        providers.append("telegram")
    return providers


def providers_html(next_path: str, base_url: str) -> str:
    """Buttons for the enabled OAuth providers on auth pages."""
    parts: List[str] = []
    if google_configured():
        href = "/auth/google?next=" + urllib.parse.quote(next_path or "/app", safe="")
        parts.append(
            '<a class="provider-button provider-google" href="{}">Войти с Google</a>'.format(
                html.escape(href, quote=True)
            )
        )
    if telegram_configured():
        bot = html.escape(telegram_bot_username(), quote=True)
        auth_url = html.escape(base_url.rstrip("/") + "/auth/telegram", quote=True)
        parts.append(
            '<div class="provider-telegram-wrap">'
            '<script async src="https://telegram.org/js/telegram-widget.js?22" '
            'data-telegram-login="{}" data-size="large" data-auth-url="{}" '
            'data-request-access="write"></script></div>'.format(bot, auth_url)
        )
    if not parts:
        return ""
    return '<div class="provider-list">' + "".join(parts) + "</div>"


def registration_methods_html(next_path: str, base_url: str) -> str:
    """Landing cards: e-mail signup + Google + Telegram (configured or placeholder)."""
    next_q = urllib.parse.quote(next_path or "/app", safe="")
    register_href = html.escape("/register?next=" + next_q, quote=True)
    login_href = html.escape("/login?next=" + next_q, quote=True)

    email_card = (
        f'<a class="auth-method auth-method-email" href="{register_href}">'
        '<span class="auth-method-label">Почта</span>'
        '<span class="auth-method-desc">Регистрация и вход по e-mail</span>'
        '<span class="auth-method-cta">Создать кабинет →</span></a>'
    )

    if google_configured():
        google_href = html.escape(
            "/auth/google?next=" + urllib.parse.quote(next_path or "/app", safe=""),
            quote=True,
        )
        google_card = (
            f'<a class="auth-method auth-method-google" href="{google_href}">'
            '<span class="auth-method-label">Google</span>'
            '<span class="auth-method-desc">Быстрый вход без отдельного пароля</span>'
            '<span class="auth-method-cta">Продолжить →</span></a>'
        )
    else:
        google_card = (
            '<div class="auth-method auth-method-muted" aria-disabled="true">'
            '<span class="auth-method-label">Google</span>'
            '<span class="auth-method-desc">Включится после настройки OAuth на сервере</span>'
            "</div>"
        )

    if telegram_configured():
        bot = html.escape(telegram_bot_username(), quote=True)
        auth_url = html.escape(base_url.rstrip("/") + "/auth/telegram", quote=True)
        telegram_card = (
            '<div class="auth-method auth-method-telegram">'
            '<span class="auth-method-label">Telegram</span>'
            '<span class="auth-method-desc">Вход через официальный виджет</span>'
            '<script async src="https://telegram.org/js/telegram-widget.js?22" '
            f'data-telegram-login="{bot}" data-size="large" data-auth-url="{auth_url}" '
            'data-request-access="write"></script></div>'
        )
    else:
        telegram_card = (
            '<div class="auth-method auth-method-muted" aria-disabled="true">'
            '<span class="auth-method-label">Telegram</span>'
            '<span class="auth-method-desc">Включится после токена бота в KLYPIX_TELEGRAM_TOKEN</span>'
            "</div>"
        )

    login_note = f'<p class="auth-methods-note">Уже есть кабинет? <a href="{login_href}">Войти</a></p>'
    return (
        '<div class="auth-methods-grid">'
        + email_card
        + google_card
        + telegram_card
        + "</div>"
        + login_note
    )
