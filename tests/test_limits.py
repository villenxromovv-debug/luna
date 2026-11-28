import os
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient

from luna import accounts, analytics, limits
import luna.app as app_module


class DbTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmp.name, "klypix.db")
        self._env = patch.dict(os.environ, {"KLYPIX_DB_PATH": self.db_path}, clear=False)
        self._env.start()
        os.environ.pop(limits.ENV_DAILY_TASKS, None)
        self.addCleanup(self._env.stop)
        self.addCleanup(self._tmp.cleanup)

    def make_user(self):
        return accounts.create_user(
            f"quota-{uuid.uuid4().hex}@example.com", "a-long-password"
        )


class TestQuotaFunctions(DbTestCase):
    def test_unset_zero_and_invalid_limits_are_unlimited(self):
        user = self.make_user()
        for value in ("", "0", "-5", "not-a-number"):
            with patch.dict(os.environ, {limits.ENV_DAILY_TASKS: value}):
                self.assertIsNone(limits.remaining(user.id), value)
                for _ in range(3):
                    limits.record_task_start(user.id, "type_yt_video")
                limits.check_quota(user.id)  # must not raise

    def test_used_today_counts_only_this_user_and_calendar_day(self):
        user = self.make_user()
        other = self.make_user()
        with patch.dict(os.environ, {limits.ENV_DAILY_TASKS: "3"}):
            limits.record_task_start(user.id, "type_yt_video")
            limits.record_task_start(other.id, "type_yt_video")
            limits.record_task_start(other.id, "type_yt_video")

            analytics.init_db()
            yesterday = (
                datetime.now(timezone.utc) - timedelta(days=1)
            ).strftime("%Y-%m-%dT%H:%M:%SZ")
            with accounts.open_db() as conn:
                conn.execute(
                    "INSERT INTO events (user_id, kind, name, meta, created_at) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (user.id, limits.TASK_EVENT_KIND, limits.TASK_EVENT_NAME, None, yesterday),
                )

            self.assertEqual(limits.used_today(user.id), 1)
            self.assertEqual(limits.used_today(other.id), 2)
            self.assertEqual(limits.remaining(user.id), 2)
            self.assertEqual(limits.remaining(other.id), 1)

    def test_exceeded_quota_raises_a_russian_message_with_reset(self):
        user = self.make_user()
        with patch.dict(os.environ, {limits.ENV_DAILY_TASKS: "1"}):
            limits.record_task_start(user.id, "type_yt_video")
            with self.assertRaises(limits.QuotaExceeded) as caught:
                limits.check_quota(user.id)
        message = str(caught.exception)
        self.assertIn("Дневной лимит задач исчерпан", message)
        self.assertIn("1 задача в сутки", message)
        self.assertIn("00:00 UTC", message)
        self.assertIn("Новый лимит откроется", message)
        self.assertEqual(caught.exception.limit, 1)

    def test_reserve_task_records_the_start_for_later_counts(self):
        user = self.make_user()
        with patch.dict(os.environ, {limits.ENV_DAILY_TASKS: "2"}):
            limits.reserve_task(user.id, "type_yt_video")
            limits.reserve_task(user.id, "type_ig_reels")
            self.assertEqual(limits.remaining(user.id), 0)
            with self.assertRaises(limits.QuotaExceeded):
                limits.reserve_task(user.id, "type_yt_video")


class TestProcessQuotaRoute(DbTestCase):
    payload = {
        "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "action": "type_yt_video",
        "workspace_name": "Quota Workspace",
    }

    def setUp(self):
        super().setUp()
        self.user = self.make_user()
        token = accounts.create_session(self.user.id)
        self.client = TestClient(app_module.app)
        self.client.cookies.set(accounts.SESSION_COOKIE, token)
        existing = set(app_module.jobs)
        self.addCleanup(self._drop_new_jobs, existing)

    @staticmethod
    def _drop_new_jobs(existing):
        for job_id in set(app_module.jobs) - existing:
            app_module.jobs.pop(job_id, None)
            app_module.job_requests.pop(job_id, None)
            app_module.job_cancel_events.pop(job_id, None)
            app_module.job_finished.discard(job_id)

    def _post(self):
        with patch("luna.app.external_url_problem", return_value=None), patch(
            "luna.app._worker_process"
        ):
            return self.client.post("/api/process", json=self.payload)

    def test_third_task_in_one_day_returns_429_and_records_the_refusal(self):
        with patch.dict(os.environ, {limits.ENV_DAILY_TASKS: "2"}):
            first = self._post()
            second = self._post()
            third = self._post()

        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(second.status_code, 200, second.text)
        self.assertEqual(third.status_code, 429, third.text)
        detail = third.json()["detail"]
        self.assertIn("Дневной лимит задач исчерпан", detail)
        self.assertIn("2 задачи в сутки", detail)
        self.assertIn("00:00 UTC", detail)
        self.assertEqual(third.headers.get("X-Luna-Error-Code"), "DAILY_QUOTA_EXCEEDED")

        analytics.init_db()
        with accounts.open_db() as conn:
            starts = conn.execute(
                "SELECT COUNT(*) AS total FROM events WHERE user_id = ? AND kind = ? AND name = ?",
                (self.user.id, limits.TASK_EVENT_KIND, limits.TASK_EVENT_NAME),
            ).fetchone()["total"]
            refusals = conn.execute(
                "SELECT COUNT(*) AS total FROM events WHERE user_id = ? AND kind = ? AND name = ?",
                (self.user.id, limits.REFUSAL_EVENT_KIND, limits.REFUSAL_EVENT_NAME),
            ).fetchone()["total"]
        self.assertEqual(starts, 2)
        self.assertEqual(refusals, 1)

    def test_unset_quota_leaves_process_unchanged(self):
        with patch.dict(os.environ, {limits.ENV_DAILY_TASKS: ""}):
            responses = [self._post() for _ in range(3)]
        for response in responses:
            self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(limits.remaining(self.user.id), None)

    def test_anonymous_calls_are_not_quota_checked(self):
        anonymous = TestClient(app_module.app)
        with patch.dict(os.environ, {limits.ENV_DAILY_TASKS: "1"}), patch(
            "luna.app.external_url_problem", return_value=None
        ), patch("luna.app._worker_process"):
            responses = [
                anonymous.post("/api/process", json=self.payload) for _ in range(2)
            ]
        for response in responses:
            self.assertEqual(response.status_code, 200, response.text)


if __name__ == "__main__":
    unittest.main()
