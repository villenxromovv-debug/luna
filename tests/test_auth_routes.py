import os
import unittest
import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient

from luna import accounts
from luna.app import app


def _email(prefix="user"):
    return f"{prefix}-{uuid.uuid4().hex}@example.com"


def _register(client, email=None, password="test-password-123", next_path="/app"):
    email = email or _email()
    response = client.post(
        "/register",
        data={
            "email": email,
            "password": password,
            "password_confirm": password,
            "next": next_path,
        },
        follow_redirects=False,
    )
    return response, email


class AuthRouteTests(unittest.TestCase):
    def setUp(self):
        accounts.reset_rate_limiter()
        self.client = TestClient(app)

    def test_landing_page_is_public(self):
        response = self.client.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertIn("text/html", response.headers["content-type"])
        self.assertIn("Klypix", response.text)
        self.assertIn("Medeo", response.text)
        self.assertIn("landing.js", response.text)
        self.assertIn("Начать бесплатно", response.text)
        self.assertIn("marketing-menu", response.text)
        self.assertIn("auth-method-email", response.text)
        self.assertIn("clipper", response.text)
        self.assertNotIn("в вашем кабинете", response.text)

    def test_studio_requires_a_session(self):
        response = self.client.get("/app", follow_redirects=False)
        self.assertEqual(response.status_code, 303)
        self.assertEqual(response.headers["location"], "/login?next=/app")

    def test_admin_requires_a_session(self):
        response = self.client.get("/admin", follow_redirects=False)
        self.assertEqual(response.status_code, 303)
        self.assertEqual(response.headers["location"], "/login?next=/admin")

    def test_register_sets_a_secure_session_cookie_and_opens_the_studio(self):
        response, _ = _register(self.client)
        self.assertEqual(response.status_code, 303)
        self.assertEqual(response.headers["location"], "/app")
        cookie = response.headers.get("set-cookie", "")
        self.assertIn("klypix_session=", cookie)
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=lax", cookie)
        self.assertIn("Max-Age=2592000", cookie)
        self.assertNotIn("Secure", cookie)  # plain HTTP locally
        self.assertEqual(self.client.get("/app", follow_redirects=False).status_code, 200)

    def test_secure_flag_is_added_behind_https(self):
        client = TestClient(app, base_url="https://testserver")
        response, _ = _register(client)
        self.assertEqual(response.status_code, 303)
        self.assertIn("Secure", response.headers.get("set-cookie", ""))

    def test_registration_validation_and_duplicate_email(self):
        short, email = _register(self.client, password="short")
        self.assertEqual(short.status_code, 400)
        self.assertIn("10", short.text)

        first, email = _register(self.client)
        self.assertEqual(first.status_code, 303)
        duplicate, _ = _register(self.client, email=email.upper())
        self.assertEqual(duplicate.status_code, 400)
        self.assertIn("уже существует", duplicate.text)

    def test_unsafe_next_is_ignored(self):
        response, _ = _register(self.client, next_path="//evil.example/steal")
        self.assertEqual(response.status_code, 303)
        self.assertEqual(response.headers["location"], "/app")

    def test_login_rejects_bad_password_and_accepts_good_one(self):
        email = _email("login")
        accounts.create_user(email, "a-long-password")
        bad = self.client.post(
            "/login",
            data={"email": email, "password": "wrong-password", "next": "/app"},
            follow_redirects=False,
        )
        self.assertEqual(bad.status_code, 401)
        self.assertIn("Неверная почта или пароль", bad.text)

        good = self.client.post(
            "/login",
            data={"email": email, "password": "a-long-password", "next": "/app"},
            follow_redirects=False,
        )
        self.assertEqual(good.status_code, 303)
        self.assertEqual(good.headers["location"], "/app")

    def test_logout_deletes_the_session(self):
        _register(self.client)
        self.assertEqual(self.client.get("/app", follow_redirects=False).status_code, 200)
        response = self.client.post("/logout", follow_redirects=False)
        self.assertEqual(response.status_code, 303)
        self.assertEqual(response.headers["location"], "/")
        self.assertEqual(self.client.get("/app", follow_redirects=False).status_code, 303)

    def test_first_user_or_listed_email_becomes_admin(self):
        if accounts.count_users() == 0:
            accounts.create_user(_email("seed"), "a-long-password")
        email = _email("boss")
        with patch.dict(os.environ, {"KLYPIX_ADMIN_EMAILS": email}):
            response, _ = _register(self.client, email=email)
            self.assertEqual(response.status_code, 303)
            admin = self.client.get("/admin")
        self.assertEqual(admin.status_code, 200)
        self.assertIn("Всего пользователей", admin.text)
        self.assertIn("Топ событий", admin.text)

    def test_404_is_html_for_pages_and_json_for_api(self):
        page = self.client.get("/no-such-page")
        self.assertEqual(page.status_code, 404)
        self.assertIn("text/html", page.headers["content-type"])
        api = self.client.get("/api/no-such-endpoint")
        self.assertEqual(api.status_code, 404)
        self.assertIn("application/json", api.headers["content-type"])

    def test_provider_buttons_are_omitted_without_env(self):
        with patch.dict(
            os.environ,
            {
                "KLYPIX_GOOGLE_CLIENT_ID": "",
                "KLYPIX_GOOGLE_CLIENT_SECRET": "",
                "KLYPIX_TELEGRAM_TOKEN": "",
                "KLYPIX_TELEGRAM_BOT": "",
            },
        ):
            html = self.client.get("/login").text
        self.assertNotIn("/auth/google", html)
        self.assertNotIn("telegram-widget.js", html)


if __name__ == "__main__":
    unittest.main()
