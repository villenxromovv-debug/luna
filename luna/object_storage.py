# Copyright (C) 2026 Miqdad
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# This file is part of Luna. See LICENSE and NOTICE at the repository root.
"""S3-compatible object storage for Yandex Object Storage.

Stdlib and requests only: boto3 is deliberately not a dependency. The adapter
is inactive until ``KLYPIX_S3_ENDPOINT``, ``KLYPIX_S3_BUCKET``,
``KLYPIX_S3_KEY_ID`` and ``KLYPIX_S3_SECRET`` are all set. Disabled calls never
raise; they return a failure status so callers keep storing media locally.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import urllib.parse
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, Optional, Tuple

import requests

logger = logging.getLogger(__name__)

ENV_ENDPOINT = "KLYPIX_S3_ENDPOINT"
ENV_BUCKET = "KLYPIX_S3_BUCKET"
ENV_KEY_ID = "KLYPIX_S3_KEY_ID"
ENV_SECRET = "KLYPIX_S3_SECRET"
ENV_REGION = "KLYPIX_S3_REGION"
ENV_PREFIX = "KLYPIX_S3_PREFIX"

DEFAULT_REGION = "ru-central1"
DEFAULT_PREFIX = "media"
SERVICE = "s3"
EMPTY_PAYLOAD_HASH = hashlib.sha256(b"").hexdigest()
REQUEST_TIMEOUT = 60


@dataclass(frozen=True)
class _Config:
    endpoint: str
    bucket: str
    key_id: str
    secret: str
    region: str
    prefix: str


def _config() -> _Config:
    return _Config(
        endpoint=(os.getenv(ENV_ENDPOINT) or "").strip().rstrip("/"),
        bucket=(os.getenv(ENV_BUCKET) or "").strip(),
        key_id=(os.getenv(ENV_KEY_ID) or "").strip(),
        secret=(os.getenv(ENV_SECRET) or "").strip(),
        region=(os.getenv(ENV_REGION) or "").strip() or DEFAULT_REGION,
        prefix=(os.getenv(ENV_PREFIX) or "").strip().strip("/") or DEFAULT_PREFIX,
    )


def _enabled(cfg: _Config) -> bool:
    return bool(cfg.endpoint and cfg.bucket and cfg.key_id and cfg.secret)


def is_enabled() -> bool:
    """True only when endpoint, bucket, key id and secret are all present."""
    return _enabled(_config())


def _display_endpoint(endpoint: str) -> str:
    """Endpoint without any userinfo, for the admin page."""
    parsed = urllib.parse.urlsplit(endpoint)
    if parsed.scheme and parsed.netloc:
        host = parsed.hostname or ""
        if parsed.port:
            host = f"{host}:{parsed.port}"
        return f"{parsed.scheme}://{host}"
    return endpoint.split("?", 1)[0].split("#", 1)[0]


def explain() -> str:
    """One short Russian status line for /admin. Never includes credentials."""
    cfg = _config()
    if not cfg.endpoint or not cfg.bucket:
        return "S3-хранилище выключено: не заданы KLYPIX_S3_ENDPOINT и KLYPIX_S3_BUCKET."
    endpoint = _display_endpoint(cfg.endpoint)
    if not cfg.key_id or not cfg.secret:
        return (
            f"S3-хранилище выключено: endpoint {endpoint}, bucket {cfg.bucket}, "
            f"префикс {cfg.prefix}; ключи доступа не заданы."
        )
    return (
        f"S3-хранилище включено: endpoint {endpoint}, bucket {cfg.bucket}, "
        f"префикс {cfg.prefix}."
    )


def _object_key(key: str, cfg: Optional[_Config] = None) -> str:
    """Join the configured prefix with a caller key and percent-encode segments."""
    cfg = cfg or _config()
    clean = str(key or "").strip().lstrip("/")
    if cfg.prefix and not clean.startswith(f"{cfg.prefix}/"):
        clean = f"{cfg.prefix}/{clean}" if clean else cfg.prefix
    segments = []
    for segment in clean.split("/"):
        if segment in ("", ".", ".."):
            continue
        segments.append(urllib.parse.quote(segment, safe="-_.~"))
    return "/".join(segments)


def _object_path(key: str, cfg: Optional[_Config] = None) -> str:
    cfg = cfg or _config()
    parsed = urllib.parse.urlsplit(cfg.endpoint)
    base_path = parsed.path.rstrip("/")
    encoded_key = _object_key(key, cfg)
    return f"{base_path}/{cfg.bucket}/{encoded_key}"


def _object_url(key: str, cfg: Optional[_Config] = None) -> str:
    cfg = cfg or _config()
    parsed = urllib.parse.urlsplit(cfg.endpoint)
    return urllib.parse.urlunsplit(
        (parsed.scheme, parsed.netloc, _object_path(key, cfg), "", "")
    )


def public_url(key: str) -> Optional[str]:
    """Public URL of an object, or None while the adapter is disabled."""
    cfg = _config()
    if not _enabled(cfg):
        return None
    return _object_url(key, cfg)


def _sign(secret_key: bytes, message: str) -> bytes:
    return hmac.new(secret_key, message.encode("utf-8"), hashlib.sha256).digest()


def _signing_key(secret: str, date_stamp: str, region: str) -> bytes:
    key = _sign(f"AWS4{secret}".encode("utf-8"), date_stamp)
    key = _sign(key, region)
    key = _sign(key, SERVICE)
    return _sign(key, "aws4_request")


def _sha256_file(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _sign_headers(
    method: str,
    url: str,
    payload_hash: str,
    cfg: _Config,
    now: Optional[datetime] = None,
) -> Tuple[Dict[str, str], str, str]:
    """Build SigV4 headers for one path-style request.

    Returns ``(headers, canonical_request, signature)``. The URL must already
    carry a percent-encoded path; ``_object_url`` guarantees that.
    """
    moment = now or datetime.now(timezone.utc)
    amz_date = moment.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = moment.strftime("%Y%m%d")
    parsed = urllib.parse.urlsplit(url)
    host = parsed.netloc
    canonical_uri = parsed.path or "/"

    canonical_values = {
        "host": host,
        "x-amz-content-sha256": payload_hash,
        "x-amz-date": amz_date,
    }
    signed_headers = ";".join(sorted(canonical_values))
    canonical_headers = "".join(
        f"{name}:{canonical_values[name]}\n" for name in sorted(canonical_values)
    )
    canonical_request = (
        f"{method}\n{canonical_uri}\n\n{canonical_headers}\n"
        f"{signed_headers}\n{payload_hash}"
    )
    scope = f"{date_stamp}/{cfg.region}/{SERVICE}/aws4_request"
    string_to_sign = "\n".join(
        [
            "AWS4-HMAC-SHA256",
            amz_date,
            scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ]
    )
    signature = hmac.new(
        _signing_key(cfg.secret, date_stamp, cfg.region),
        string_to_sign.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    headers = {
        "Host": host,
        "X-Amz-Content-Sha256": payload_hash,
        "X-Amz-Date": amz_date,
        "Authorization": (
            f"AWS4-HMAC-SHA256 Credential={cfg.key_id}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
    }
    return headers, canonical_request, signature


def upload_file(local_path: str, key: str) -> Dict[str, Any]:
    """Upload one local file. Returns a status dict and never raises."""
    cfg = _config()
    object_key = _object_key(key, cfg)
    if not _enabled(cfg):
        return {"ok": False, "status": "disabled", "key": object_key}
    if not os.path.isfile(local_path):
        return {"ok": False, "status": "missing_source", "key": object_key}
    try:
        payload_hash = _sha256_file(local_path)
        url = _object_url(key, cfg)
        headers, _canonical, _signature = _sign_headers(
            "PUT", url, payload_hash, cfg
        )
        with open(local_path, "rb") as handle:
            response = requests.put(
                url, data=handle, headers=headers, timeout=REQUEST_TIMEOUT
            )
        if response.status_code in (200, 201):
            return {
                "ok": True,
                "status": "uploaded",
                "key": object_key,
                "etag": response.headers.get("ETag", ""),
                "url": _object_url(key, cfg),
            }
        logger.warning("S3 upload failed with HTTP %s", response.status_code)
        return {
            "ok": False,
            "status": "http_error",
            "key": object_key,
            "status_code": response.status_code,
        }
    except (OSError, requests.RequestException) as exc:
        logger.warning("S3 upload failed: %s", type(exc).__name__)
        return {
            "ok": False,
            "status": "error",
            "key": object_key,
            "error": type(exc).__name__,
        }


def delete_object(key: str) -> Dict[str, Any]:
    """Delete one object. Returns a status dict and never raises."""
    cfg = _config()
    object_key = _object_key(key, cfg)
    if not _enabled(cfg):
        return {"ok": False, "status": "disabled", "key": object_key}
    try:
        url = _object_url(key, cfg)
        headers, _canonical, _signature = _sign_headers(
            "DELETE", url, EMPTY_PAYLOAD_HASH, cfg
        )
        response = requests.delete(url, headers=headers, timeout=REQUEST_TIMEOUT)
        if response.status_code in (200, 204):
            return {"ok": True, "status": "deleted", "key": object_key}
        logger.warning("S3 delete failed with HTTP %s", response.status_code)
        return {
            "ok": False,
            "status": "http_error",
            "key": object_key,
            "status_code": response.status_code,
        }
    except requests.RequestException as exc:
        logger.warning("S3 delete failed: %s", type(exc).__name__)
        return {
            "ok": False,
            "status": "error",
            "key": object_key,
            "error": type(exc).__name__,
        }
