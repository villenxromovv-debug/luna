"""HTTP Basic auth gate in front of the local Luna server.

Listens on 127.0.0.1:8010, asks for a password, then forwards the request to
http://127.0.0.1:8000 unchanged. cloudflared points the public hostname at this
port, so the tunnel never exposes an unauthenticated Luna.

Password source, first match wins:
  LUNA_GATE_PASS environment variable
  %USERPROFILE%\\.luna-remote\\password.txt

Run:  python deploy/auth_gate.py
"""

from __future__ import annotations

import base64
import http.client
import os
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

UPSTREAM_HOST = "127.0.0.1"
UPSTREAM_PORT = 8000
LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = 8010
CHUNK = 256 * 1024

# Abuse guards: per-client-IP sliding windows. The gate is the only public door,
# so it is also the cheapest place to stop password guessing and request floods.
REQUESTS_PER_MINUTE = 240
AUTH_FAILURES_PER_MINUTE = 12

_RATE_LOCK = threading.Lock()
_REQUEST_HITS: dict[str, deque] = {}
_FAILURE_HITS: dict[str, deque] = {}


def _hit(bucket: dict[str, deque], ip: str, limit: int, window: float = 60.0) -> bool:
    """Record a hit for ip and return True when it is still inside the limit."""
    now = time.monotonic()
    with _RATE_LOCK:
        queue = bucket.setdefault(ip, deque())
        while queue and now - queue[0] > window:
            queue.popleft()
        if len(queue) >= limit:
            return False
        queue.append(now)
        if len(bucket) > 4096:
            for key in [k for k, v in bucket.items() if not v or now - v[-1] > 300]:
                bucket.pop(key, None)
        return True


HOP_BY_HOP = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
}


def load_password() -> str:
    env = (os.environ.get("LUNA_GATE_PASS") or "").strip()
    if env:
        return env
    path = Path(os.environ.get("USERPROFILE", str(Path.home()))) / ".luna-remote" / "password.txt"
    try:
        return path.read_text(encoding="ascii").strip()
    except OSError:
        return ""


PASSWORD = load_password()


def _authorized(header: str) -> bool:
    if not PASSWORD or not header.lower().startswith("basic "):
        return False
    try:
        decoded = base64.b64decode(header[6:].strip()).decode("utf-8", "replace")
    except Exception:
        return False
    _, _, given = decoded.partition(":")
    return given == PASSWORD


class GateHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    def _deny(self) -> None:
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Basic realm="Luna", charset="UTF-8"')
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _too_many(self) -> None:
        self.close_connection = True
        body = b"Too many requests\n"
        self.send_response(429)
        self.send_header("Retry-After", "60")
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> bytes:
        length = self.headers.get("Content-Length")
        if length is not None:
            return self.rfile.read(int(length))
        if (self.headers.get("Transfer-Encoding") or "").lower() == "chunked":
            chunks = []
            while True:
                size_line = self.rfile.readline().strip()
                size = int(size_line.split(b";")[0] or b"0", 16)
                if size == 0:
                    self.rfile.readline()
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.readline()
            return b"".join(chunks)
        return b""

    def _proxy(self) -> None:
        ip = self.client_address[0]
        if not _hit(_REQUEST_HITS, ip, REQUESTS_PER_MINUTE):
            self._too_many()
            return
        if not _authorized(self.headers.get("Authorization", "")):
            if not _hit(_FAILURE_HITS, ip, AUTH_FAILURES_PER_MINUTE):
                self._too_many()
                return
            self.close_connection = True
            self._deny()
            return

        body = self._read_body()

        headers = {}
        for key, value in self.headers.items():
            lowered = key.lower()
            if lowered in HOP_BY_HOP or lowered == "content-length":
                continue
            if lowered == "authorization":
                continue
            if lowered == "x-forwarded-proto":
                continue
            headers[key] = value
        headers["Host"] = "127.0.0.1:%d" % UPSTREAM_PORT
        headers["X-Forwarded-Proto"] = "https"
        headers["X-Forwarded-For"] = self.client_address[0]
        if body:
            headers["Content-Length"] = str(len(body))

        conn = http.client.HTTPConnection(UPSTREAM_HOST, UPSTREAM_PORT, timeout=600)
        try:
            conn.request(self.command, self.path, body=body or None, headers=headers)
            upstream = conn.getresponse()
        except Exception as exc:  # upstream down
            self.close_connection = True
            self.send_response(502)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            payload = ("Luna недоступна: %s\n" % exc).encode("utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            conn.close()
            return

        self.send_response(upstream.status, upstream.reason)
        length = upstream.getheader("Content-Length")
        for key, value in upstream.getheaders():
            if key.lower() in HOP_BY_HOP or key.lower() == "content-length":
                continue
            self.send_header(key, value)
        if length is not None:
            self.send_header("Content-Length", length)
        else:
            self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        try:
            if length is not None:
                remaining = int(length)
                while remaining > 0:
                    data = upstream.read(min(CHUNK, remaining))
                    if not data:
                        break
                    self.wfile.write(data)
                    remaining -= len(data)
            else:
                while True:
                    data = upstream.read(CHUNK)
                    if not data:
                        break
                    self.wfile.write(b"%X\r\n" % len(data) + data + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            upstream.close()
            conn.close()

    do_GET = _proxy
    do_HEAD = _proxy
    do_POST = _proxy
    do_PUT = _proxy
    do_PATCH = _proxy
    do_DELETE = _proxy
    do_OPTIONS = _proxy


def main() -> None:
    if not PASSWORD:
        raise SystemExit("No password: set LUNA_GATE_PASS or %USERPROFILE%\\.luna-remote\\password.txt")
    server = ThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), GateHandler)
    server.daemon_threads = True
    sys.stderr.write("Luna auth gate on http://%s:%d -> http://%s:%d\n" % (LISTEN_HOST, LISTEN_PORT, UPSTREAM_HOST, UPSTREAM_PORT))
    server.serve_forever()


if __name__ == "__main__":
    main()
