import os
import tempfile
import uuid

# TestClient sends Host: testserver, which the host allowlist would reject.
os.environ.setdefault("LUNA_ALLOWED_HOSTS", "testserver")

# Keep auth users and analytics out of the developer's real database. tests/__init__
# runs before any test module imports luna.app, and accounts re-reads this env var.
if "KLYPIX_DB_PATH" not in os.environ:
    _TEST_DATA_DIR = tempfile.mkdtemp(prefix="luna-tests-")
    os.environ["KLYPIX_DB_PATH"] = os.path.join(_TEST_DATA_DIR, "klypix.db")
os.environ.setdefault("KLYPIX_SECRET", "luna-test-secret")


def login_test_user(client):
    """Register a fresh account through the real form and keep its session cookie."""
    from luna import accounts

    if accounts.SESSION_COOKIE in client.cookies:
        return None
    email = f"test-{uuid.uuid4().hex}@example.com"
    response = client.post(
        "/register",
        data={
            "email": email,
            "password": "test-password-123",
            "password_confirm": "test-password-123",
            "next": "/app",
        },
        follow_redirects=False,
    )
    assert response.status_code == 303, response.text
    return email


def page_source(client):
    """The studio page plus the CSS and JS files it loads, for string checks on the UI."""
    import re

    login_test_user(client)
    html = client.get("/app").text
    parts = [html]
    for path in re.findall(r'"(/assets/ui/[^"?]+)', html):
        res = client.get(path)
        assert res.status_code == 200, path
        parts.append(res.text)
    return "\n".join(parts)
