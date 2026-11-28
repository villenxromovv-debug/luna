# Copyright (C) 2026 Miqdad
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# This file is part of Luna. See LICENSE and NOTICE at the repository root.
"""Platform counters derived from the job/start analytics events."""

from __future__ import annotations

import unittest

from luna import analytics, limits


class PlatformCountTests(unittest.TestCase):
    def setUp(self):
        analytics.init_db()
        with analytics.open_db() as conn:
            conn.execute("DELETE FROM events")

    def test_counts_only_job_starts_and_ignores_bad_meta(self):
        analytics.record_event(1, "job", "start", {"action": "type_yt_video", "platform": "youtube"})
        analytics.record_event(1, "job", "start", {"action": "type_yt_video", "platform": "youtube"})
        analytics.record_event(2, "job", "start", {"action": "type_twitch_video", "platform": "twitch"})
        analytics.record_event(3, "job", "start", {"action": "type_tiktok_video"})
        analytics.record_event(4, "quota", "refused", {"limit": 2, "platform": "youtube"})
        with analytics.open_db() as conn:
            conn.execute(
                "INSERT INTO events (user_id, kind, name, meta, created_at) "
                "VALUES (5, 'job', 'start', 'not json', '2999-01-01T00:00:00Z')"
            )

        self.assertEqual(analytics.platform_counts(7), [("youtube", 2), ("twitch", 1)])

    def test_dashboard_exposes_platforms(self):
        analytics.record_event(1, "job", "start", {"action": "type_yt_clip", "platform": "youtube"})
        data = analytics.dashboard()
        self.assertIn("platforms", data)
        self.assertIn(("youtube", 1), data["platforms"])

    def test_quota_still_counts_with_platform_meta(self):
        analytics.record_event(1, "job", "start", {"action": "type_yt_video", "platform": "youtube"})
        self.assertEqual(limits.used_today(1), 1)


if __name__ == "__main__":
    unittest.main()
