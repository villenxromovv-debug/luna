import base64
import hashlib
import hmac
import json
import os
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from unittest.mock import patch

from luna import accounts


class _TempDatabase(unittest.TestCase):
    """Every test gets its own SQLite file via KLYPIX_DB_PATH."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmp.name, "klypix.db")
        self._env = patch.dict(
            os.environ,
            {"KLYPIX_DB_PATH": self.db_path, "KLYPIX_SECRET": "test-secret"},
        )
        self._env.start()
        accounts.reset_rate_limiter()

    def tearDown(self):
        accounts.reset_rate_limiter()
        self._env.stop()
        self._tmp.cleanup()


class TestPasswordHashing(unittest.TestCase):
    def test_hash_format_and_roundtrip(self):
        stored = accounts.hash_password("correct horse battery")
        parts = stored.split("$")
        self.assertEqual(len(parts), 6)
        self.assertEqual(parts[0], "scrypt")
        self.assertEqual((parts[1], parts[2], parts[3]), ("16384", "8", "1"))
        self.assertNotIn("correct horse battery", stored)
        self.assertTrue(accounts.verify_password("correct horse battery", stored))
        self.assertFalse(accounts.verify_password("wrong password", stored))

    def test_each_hash_has_its_own_salt(self):
        first = accounts.hash_password("same password")
        second = accounts.hash_password("same password")
        self.assertNotEqual(first, second)
        self.assertTrue(accounts.verify_password("same password", first))
        self.assertTrue(accounts.verify_password("same password", second))

    def test_malformed_or_empty_stored_hash_fails_closed(self):
        for stored in ("", None, "plaintext", "scrypt$1$2$3", "bcrypt$1$2$3$c2FsdA==$aGFzaA=="):
            self.assertFalse(accounts.verify_password("password", stored))
        self.assertFalse(accounts.verify_password("", accounts.hash_password("password")))


class TestUsers(_TempDatabase):
    def test_first_user_is_admin(self):
        first = accounts.create_user("first@example.com", "a-long-password")
        second = accounts.create_user("second@example.com", "a-long-password")
        self.assertTrue(accounts.user_is_admin(first))
        self.assertFalse(accounts.user_is_admin(second))
        self.assertEqual(accounts.count_users(), 2)

    def test_admin_emails_from_env(self):
        accounts.create_user("owner@example.com", "a-long-password")
        member = accounts.create_user("boss@example.com", "a-long-password")
        with patch.dict(os.environ, {"KLYPIX_ADMIN_EMAILS": " BOSS@example.com , other@example.com "}):
            self.assertTrue(accounts.user_is_admin(member))
        self.assertFalse(accounts.user_is_admin(None))

    def test_email_lookup_is_case_insensitive_and_duplicates_are_refused(self):
        user = accounts.create_user("Person@Example.com", "a-long-password")
        self.assertEqual(user.email, "Person@Example.com")
        found = accounts.get_user_by_email("person@example.com")
        self.assertIsNotNone(found)
        self.assertEqual(found.id, user.id)
        with self.assertRaises(accounts.DuplicateUser):
            accounts.create_user("PERSON@example.COM", "another-long-password")

    def test_authenticate_only_accepts_the_right_password(self):
        user = accounts.create_user("login@example.com", "a-long-password")
        self.assertIsNotNone(accounts.authenticate("LOGIN@example.com", "a-long-password"))
        self.assertIsNone(accounts.authenticate("login@example.com", "wrong-password"))
        self.assertIsNone(accounts.authenticate("missing@example.com", "a-long-password"))
        accounts.mark_login(user.id)
        self.assertIsNotNone(accounts.get_user_by_id(user.id).last_login)

    def test_provider_account_cannot_hijack_a_local_account(self):
        local = accounts.create_user("local@example.com", "a-long-password")
        with patch.object(accounts.logger, "warning"):
            with self.assertRaises(accounts.ProviderConflict):
                accounts.link_provider_user("google", "google-sub-1", "LOCAL@example.com")
        self.assertEqual(accounts.get_user_by_provider("google", "google-sub-1"), None)
        self.assertEqual(accounts.count_users(), 1)
        self.assertEqual(accounts.get_user_by_id(local.id).provider, "local")

    def test_provider_identity_is_created_once_then_reused(self):
        first = accounts.link_provider_user("google", "google-sub-2", "oauth@example.com")
        again = accounts.link_provider_user("google", "google-sub-2", "oauth@example.com")
        self.assertEqual(first.id, again.id)
        self.assertEqual(first.provider, "google")
        self.assertEqual(accounts.count_users(), 1)

    def test_telegram_account_gets_a_synthetic_email(self):
        user = accounts.link_provider_user("telegram", "123456", "")
        self.assertEqual(user.provider, "telegram")
        self.assertTrue(user.email.endswith("@users.klypix.local"))
        self.assertEqual(accounts.get_user_by_provider("telegram", "123456").id, user.id)


class TestSessions(_TempDatabase):
    def test_session_roundtrip_stores_only_a_digest(self):
        user = accounts.create_user("session@example.com", "a-long-password")
        token = accounts.create_session(user.id)

        padding = "=" * (-len(token) % 4)
        self.assertEqual(len(base64.urlsafe_b64decode(token + padding)), 32)

        with closing(sqlite3.connect(self.db_path)) as conn:
            rows = conn.execute("SELECT token_hash FROM sessions").fetchall()
        self.assertEqual(len(rows), 1)
        self.assertNotEqual(rows[0][0], token)
        self.assertNotIn(token, rows[0][0])

        loaded = accounts.get_session_user(token)
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded.id, user.id)
        self.assertIsNone(accounts.get_session_user("not-a-real-token"))

    def test_logout_deletes_the_session(self):
        user = accounts.create_user("logout@example.com", "a-long-password")
        token = accounts.create_session(user.id)
        accounts.delete_session(token)
        self.assertIsNone(accounts.get_session_user(token))

    def test_expired_session_is_rejected_and_cleaned(self):
        user = accounts.create_user("expired@example.com", "a-long-password")
        token = accounts.create_session(user.id)
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.execute(
                "UPDATE sessions SET expires_at = ?",
                ("2000-01-01T00:00:00Z",),
            )
            conn.commit()
        self.assertIsNone(accounts.get_session_user(token))
        with closing(sqlite3.connect(self.db_path)) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0], 0)


class TestRateLimiter(unittest.TestCase):
    def setUp(self):
        accounts.reset_rate_limiter()

    def tearDown(self):
        accounts.reset_rate_limiter()

    def test_ten_failures_within_the_window_block_the_email(self):
        now = time.time()
        for index in range(accounts.RATE_LIMIT_MAX_FAILURES - 1):
            accounts.record_auth_failure("Limit@Example.com", now + index)
            self.assertFalse(accounts.auth_rate_limited("limit@example.com", now + index))
        accounts.record_auth_failure("LIMIT@example.com", now + 9)
        self.assertTrue(accounts.auth_rate_limited("limit@example.com", now + 9))
        self.assertFalse(accounts.auth_rate_limited("other@example.com", now + 9))

    def test_old_failures_age_out_of_the_window(self):
        now = time.time()
        for index in range(accounts.RATE_LIMIT_MAX_FAILURES):
            accounts.record_auth_failure("old@example.com", now)
        self.assertTrue(accounts.auth_rate_limited("old@example.com", now))
        later = now + accounts.RATE_LIMIT_WINDOW + 1
        self.assertFalse(accounts.auth_rate_limited("old@example.com", later))

    def test_success_clears_the_counter(self):
        for _ in range(accounts.RATE_LIMIT_MAX_FAILURES):
            accounts.record_auth_failure("cleared@example.com")
        self.assertTrue(accounts.auth_rate_limited("cleared@example.com"))
        accounts.clear_auth_failures("cleared@example.com")
        self.assertFalse(accounts.auth_rate_limited("cleared@example.com"))


class TestTelegramLogin(unittest.TestCase):
    def _payload(self, token, auth_date=None, **overrides):
        payload = {
            "id": "42",
            "first_name": "РўРµСЃС‚",
            "auth_date": str(auth_date if auth_date is not None else int(time.time())),
        }
        payload.update(overrides)
        check_string = "\n".join(f"{key}={payload[key]}" for key in sorted(payload))
        secret = hashlib.sha256(token.encode()).digest()
        payload["hash"] = hmac.new(secret, check_string.encode(), hashlib.sha256).hexdigest()
        return payload

    def test_valid_signature_is_accepted(self):
        token = "123456:test-bot-token"
        with patch.dict(os.environ, {"KLYPIX_TELEGRAM_TOKEN": token}):
            verified = accounts.verify_telegram_login(self._payload(token))
        self.assertEqual(verified["id"], "42")

    def test_tampered_payload_is_rejected(self):
        token = "123456:test-bot-token"
        payload = self._payload(token)
        payload["first_name"] = "РР·РјРµРЅРµРЅРѕ"
        with patch.dict(os.environ, {"KLYPIX_TELEGRAM_TOKEN": token}):
            with self.assertRaises(accounts.ProviderError):
                accounts.verify_telegram_login(payload)

    def test_stale_auth_date_is_rejected(self):
        token = "123456:test-bot-token"
        payload = self._payload(token, auth_date=int(time.time()) - accounts.TELEGRAM_AUTH_MAX_AGE - 5)
        with patch.dict(os.environ, {"KLYPIX_TELEGRAM_TOKEN": token}):
            with self.assertRaises(accounts.ProviderError):
                accounts.verify_telegram_login(payload)

    def test_extra_query_parameters_are_ignored_by_the_signature(self):
        token = "123456:test-bot-token"
        payload = self._payload(token)
        payload["next"] = "/app"  # the widget's auth URL may carry extra parameters
        with patch.dict(os.environ, {"KLYPIX_TELEGRAM_TOKEN": token}):
            verified = accounts.verify_telegram_login(payload)
        self.assertEqual(verified["id"], "42")
        self.assertNotIn("next", verified)


class TestGoogleClaims(unittest.TestCase):
    @staticmethod
    def _encode_claims(claims):
        body = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
        return f"header.{body}.signature"

    def _valid_claims(self):
        return {
            "iss": "https://accounts.google.com",
            "aud": "client-id.apps.googleusercontent.com",
            "sub": "sub-123",
            "email": "Google@Example.com",
            "email_verified": True,
            "exp": int(time.time()) + 300,
        }

    def test_valid_claims_return_subject_and_email(self):
        with patch.dict(
            os.environ,
            {"KLYPIX_GOOGLE_CLIENT_ID": "client-id.apps.googleusercontent.com"},
        ):
            subject, email = accounts._google_claims_user(self._valid_claims())
        self.assertEqual(subject, "sub-123")
        self.assertEqual(email, "Google@Example.com")

    def test_audience_mismatch_is_rejected(self):
        claims = self._valid_claims()
        claims["aud"] = "someone-else"
        with patch.dict(os.environ, {"KLYPIX_GOOGLE_CLIENT_ID": "client-id.apps.googleusercontent.com"}):
            with self.assertRaises(accounts.ProviderError):
                accounts._google_claims_user(claims)

    def test_unverified_email_is_rejected(self):
        claims = self._valid_claims()
        claims["email_verified"] = False
        with patch.dict(os.environ, {"KLYPIX_GOOGLE_CLIENT_ID": "client-id.apps.googleusercontent.com"}):
            with self.assertRaises(accounts.ProviderError):
                accounts._google_claims_user(claims)

    def test_expired_token_is_rejected(self):
        claims = self._valid_claims()
        claims["exp"] = int(time.time()) - 10
        with patch.dict(os.environ, {"KLYPIX_GOOGLE_CLIENT_ID": "client-id.apps.googleusercontent.com"}):
            with self.assertRaises(accounts.ProviderError):
                accounts._google_claims_user(claims)

    def test_decode_reads_base64url_payload(self):
        token = self._encode_claims({"email": "decoded@example.com"})
        self.assertEqual(accounts.decode_id_token(token)["email"], "decoded@example.com")


if __name__ == "__main__":
    unittest.main()
