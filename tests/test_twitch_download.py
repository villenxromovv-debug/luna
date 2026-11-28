import os
import tempfile
import unittest
from unittest.mock import patch

from luna import app


class _FakeYDL:
    """Stands in for yt_dlp.YoutubeDL: records options and fakes a downloaded file."""

    live = False
    probe_opts = None
    download_opts = None

    def __init__(self, opts):
        self.opts = opts

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def extract_info(self, url, download=False):
        if not download:
            type(self).probe_opts = self.opts
            return {"is_live": type(self).live}
        type(self).download_opts = self.opts
        path = self.opts["outtmpl"].replace("%(ext)s", "mp4")
        with open(path, "wb") as f:
            f.write(b"fake mp4 bytes")
        return {"title": "My Stream"}

    def prepare_filename(self, info):
        return ""


class TestTwitchDownload(unittest.TestCase):
    def _download(self, live):
        _FakeYDL.live = live
        _FakeYDL.probe_opts = None
        _FakeYDL.download_opts = None
        logs = []
        out_dir = tempfile.mkdtemp()
        with patch.object(app, "create_youtube_dl", lambda opts: _FakeYDL(opts)):
            path = app.download_twitch_video(
                "https://www.twitch.tv/name", out_dir, "720", log=logs.append
            )
        return path, logs

    def test_live_stream_records_from_start(self):
        path, logs = self._download(True)
        self.assertEqual(os.path.basename(path), "My Stream.mp4")
        self.assertTrue(_FakeYDL.probe_opts["skip_download"])
        self.assertTrue(_FakeYDL.download_opts["live_from_start"])
        self.assertIn("Стрим идёт", logs[0])

    def test_vod_downloads_without_live_from_start(self):
        path, logs = self._download(False)
        self.assertEqual(os.path.basename(path), "My Stream.mp4")
        self.assertNotIn("live_from_start", _FakeYDL.download_opts)
        self.assertEqual(logs, [])


if __name__ == "__main__":
    unittest.main()
