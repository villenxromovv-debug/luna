import os
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from luna import accounts, analytics


class AnalyticsTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmp.name, "klypix.db")
        self._env = patch.dict(
            os.environ,
            {"KLYPIX_DB_PATH": self.db_path, "KLYPIX_SECRET": "test-secret"},
        )
        self._env.start()

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()


class TestEvents(AnalyticsTestCase):
    def test_events_are_stored_and_aggregated(self):
        user = accounts.create_user("events@example.com", "a-long-password")
        analytics.record_event(user.id, "auth", "login", {"provider": "local"})
        analytics.record_event(user.id, "auth", "login")
        analytics.record_event(user.id, "studio", "render")
        self.assertEqual(analytics.total_events(), 3)
        top = dict(analytics.top_events(7, 10))
        self.assertEqual(top["login"], 2)
        self.assertEqual(top["render"], 1)

    def test_meta_is_json_and_truncated(self):
        analytics.record_event(None, "system", "probe", {"payload": "x" * 5000})
        conn = sqlite3.connect(self.db_path)
        try:
            meta = conn.execute("SELECT meta FROM events").fetchone()[0]
        finally:
            conn.close()
        self.assertLessEqual(len(meta), 2000)
        self.assertTrue(meta.startswith('{"payload"'))

    def test_recording_never_raises_when_the_database_is_broken(self):
        analytics.record_event(None, "system", "probe")  # create the schema first
        with patch.object(analytics, "get_db_path", return_value=self._tmp.name), \
                patch.object(analytics.logger, "warning"):
            analytics.record_event(None, "system", "broken")
        self.assertEqual(analytics.total_events(), 1)


class TestErrors(AnalyticsTestCase):
    def test_errors_are_listed_newest_first_and_truncated(self):
        analytics.record_error(7, "/api/process", "POST", "boom", "trace " * 3000)
        analytics.record_error(None, "/", "GET", "second", None)
        rows = analytics.recent_errors(20)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]["message"], "second")
        self.assertEqual(rows[1]["path"], "/api/process")
        self.assertLessEqual(len(rows[1]["traceback"]), 8000 + len("...[truncated]"))
        self.assertIsNone(rows[0]["traceback"])

    def test_recent_errors_respects_the_limit(self):
        for index in range(5):
            analytics.record_error(None, "/", "GET", f"error {index}", None)
        self.assertEqual(len(analytics.recent_errors(3)), 3)


class TestDashboard(AnalyticsTestCase):
    def test_registrations_include_empty_days(self):
        accounts.create_user("today@example.com", "a-long-password")
        rows = analytics.registrations_per_day(14)
        self.assertEqual(len(rows), 14)
        self.assertEqual(rows[-1][1], 1)
        self.assertEqual(sum(count for _, count in rows), 1)

    def test_active_users_counts_only_recent_logins(self):
        first = accounts.create_user("active@example.com", "a-long-password")
        accounts.create_user("idle@example.com", "a-long-password")
        accounts.mark_login(first.id)
        self.assertEqual(analytics.active_users_since(7), 1)

    def test_dashboard_shape(self):
        accounts.create_user("admin@example.com", "a-long-password")
        analytics.record_event(1, "auth", "register")
        analytics.record_error(None, "/broken", "GET", "oops", "Traceback")
        data = analytics.dashboard()
        self.assertEqual(data["total_users"], 1)
        self.assertEqual(data["active_7d"], 0)
        self.assertEqual(len(data["registrations"]), 14)
        self.assertEqual(data["top_events"][0], ("register", 1))
        self.assertEqual(data["errors"][0]["path"], "/broken")


if __name__ == "__main__":
    unittest.main()
