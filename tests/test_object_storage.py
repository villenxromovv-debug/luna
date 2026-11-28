import hashlib
import os
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch

from luna import object_storage


FULL_ENV = {
    object_storage.ENV_ENDPOINT: "https://storage.yandexcloud.net",
    object_storage.ENV_BUCKET: "demo-bucket",
    object_storage.ENV_KEY_ID: "AKIDEXAMPLE",
    object_storage.ENV_SECRET: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    object_storage.ENV_REGION: "ru-central1",
    object_storage.ENV_PREFIX: "media",
}


class StorageTestCase(unittest.TestCase):
    def setUp(self):
        self._env = patch.dict(os.environ, {}, clear=False)
        self._env.start()
        for name in (
            object_storage.ENV_ENDPOINT,
            object_storage.ENV_BUCKET,
            object_storage.ENV_KEY_ID,
            object_storage.ENV_SECRET,
            object_storage.ENV_REGION,
            object_storage.ENV_PREFIX,
        ):
            os.environ.pop(name, None)
        self.addCleanup(self._env.stop)


class TestEnabledAndStatus(StorageTestCase):
    def test_is_enabled_requires_endpoint_bucket_key_id_and_secret(self):
        self.assertFalse(object_storage.is_enabled())
        with patch.dict(os.environ, FULL_ENV):
            self.assertTrue(object_storage.is_enabled())
            for name in (
                object_storage.ENV_ENDPOINT,
                object_storage.ENV_BUCKET,
                object_storage.ENV_KEY_ID,
                object_storage.ENV_SECRET,
            ):
                saved = os.environ.pop(name)
                self.assertFalse(object_storage.is_enabled(), name)
                os.environ[name] = saved
            os.environ[object_storage.ENV_REGION] = ""
            os.environ[object_storage.ENV_PREFIX] = ""
            self.assertTrue(object_storage.is_enabled())
            self.assertEqual(object_storage._config().region, "ru-central1")
            self.assertEqual(object_storage._config().prefix, "media")

    def test_public_url_is_none_while_disabled(self):
        self.assertIsNone(object_storage.public_url("clips/a.mp4"))
        with patch.dict(os.environ, FULL_ENV):
            self.assertEqual(
                object_storage.public_url("clips/a.mp4"),
                "https://storage.yandexcloud.net/demo-bucket/media/clips/a.mp4",
            )

    def test_explain_never_leaks_keys(self):
        self.assertIn("выключено", object_storage.explain())

        partial = {
            object_storage.ENV_ENDPOINT: "https://storage.yandexcloud.net",
            object_storage.ENV_BUCKET: "demo-bucket",
        }
        with patch.dict(os.environ, partial):
            line = object_storage.explain()
        self.assertIn("выключено", line)
        self.assertIn("https://storage.yandexcloud.net", line)
        self.assertIn("demo-bucket", line)
        self.assertIn("ключи доступа не заданы", line)
        self.assertNotIn(FULL_ENV[object_storage.ENV_KEY_ID], line)
        self.assertNotIn(FULL_ENV[object_storage.ENV_SECRET], line)

        with patch.dict(os.environ, FULL_ENV):
            line = object_storage.explain()
        self.assertIn("включено", line)
        self.assertIn("demo-bucket", line)
        self.assertIn("media", line)
        self.assertNotIn(FULL_ENV[object_storage.ENV_KEY_ID], line)
        self.assertNotIn(FULL_ENV[object_storage.ENV_SECRET], line)


class TestUploadAndDelete(StorageTestCase):
    def test_upload_and_delete_are_safe_noops_while_disabled(self):
        with patch.object(object_storage.requests, "put") as put, patch.object(
            object_storage.requests, "delete"
        ) as delete:
            uploaded = object_storage.upload_file(__file__, "clips/a.mp4")
            deleted = object_storage.delete_object("clips/a.mp4")
        self.assertFalse(uploaded["ok"])
        self.assertEqual(uploaded["status"], "disabled")
        self.assertEqual(uploaded["key"], "media/clips/a.mp4")
        self.assertFalse(deleted["ok"])
        self.assertEqual(deleted["status"], "disabled")
        put.assert_not_called()
        delete.assert_not_called()

    def test_missing_local_file_returns_a_status_instead_of_raising(self):
        with patch.dict(os.environ, FULL_ENV):
            result = object_storage.upload_file("definitely-not-here.mp4", "clips/a.mp4")
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], "missing_source")

    def test_upload_signs_and_puts_the_expected_object(self):
        fake = MagicMock(status_code=200, headers={"ETag": '"etag-1"'})
        with patch.dict(os.environ, FULL_ENV), patch.object(
            object_storage.requests, "put", return_value=fake
        ) as put:
            result = object_storage.upload_file(__file__, "clips/a.mp4")

        self.assertTrue(result["ok"])
        self.assertEqual(result["status"], "uploaded")
        self.assertEqual(result["key"], "media/clips/a.mp4")
        self.assertEqual(result["etag"], '"etag-1"')
        url = put.call_args.args[0]
        headers = put.call_args.kwargs["headers"]
        self.assertEqual(
            url,
            "https://storage.yandexcloud.net/demo-bucket/media/clips/a.mp4",
        )
        self.assertTrue(headers["Authorization"].startswith("AWS4-HMAC-SHA256"))
        self.assertEqual(
            headers["X-Amz-Content-Sha256"],
            hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        )
        self.assertNotIn(FULL_ENV[object_storage.ENV_SECRET], str(headers))

    def test_delete_signs_and_sends_delete(self):
        fake = MagicMock(status_code=204, headers={})
        with patch.dict(os.environ, FULL_ENV), patch.object(
            object_storage.requests, "delete", return_value=fake
        ) as delete:
            result = object_storage.delete_object("clips/a.mp4")

        self.assertTrue(result["ok"])
        self.assertEqual(result["status"], "deleted")
        self.assertTrue(
            delete.call_args.kwargs["headers"]["Authorization"].startswith(
                "AWS4-HMAC-SHA256"
            )
        )
        self.assertEqual(
            delete.call_args.kwargs["headers"]["X-Amz-Content-Sha256"],
            object_storage.EMPTY_PAYLOAD_HASH,
        )


class TestSigV4(StorageTestCase):
    def test_fixed_signature_and_canonical_request(self):
        cfg = object_storage._Config(
            endpoint="https://storage.yandexcloud.net",
            bucket="demo-bucket",
            key_id="AKIDEXAMPLE",
            secret="wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            region="ru-central1",
            prefix="media",
        )
        url = object_storage._object_url("clips/clip 1.mp4", cfg)
        payload_hash = hashlib.sha256(b"hello").hexdigest()
        moment = datetime(2026, 11, 22, 12, 0, 0, tzinfo=timezone.utc)

        headers, canonical, signature = object_storage._sign_headers(
            "PUT", url, payload_hash, cfg, now=moment
        )
        second_headers, second_canonical, second_signature = (
            object_storage._sign_headers("PUT", url, payload_hash, cfg, now=moment)
        )

        expected_canonical = (
            "PUT\n"
            "/demo-bucket/media/clips/clip%201.mp4\n"
            "\n"
            "host:storage.yandexcloud.net\n"
            f"x-amz-content-sha256:{payload_hash}\n"
            "x-amz-date:20261122T120000Z\n"
            "\n"
            "host;x-amz-content-sha256;x-amz-date\n"
            f"{payload_hash}"
        )
        self.assertEqual(canonical, expected_canonical)
        self.assertEqual(second_canonical, expected_canonical)
        self.assertEqual(
            signature, "9ceacc7e78b0e83724e3ed1a78fb3d3e7b87334ccdd15da0168e83f2c76c6393"
        )
        self.assertEqual(second_signature, signature)
        self.assertEqual(second_headers["Authorization"], headers["Authorization"])
        self.assertEqual(
            headers["Authorization"],
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261122/ru-central1/s3/aws4_request, "
            "SignedHeaders=host;x-amz-content-sha256;x-amz-date, "
            "Signature=9ceacc7e78b0e83724e3ed1a78fb3d3e7b87334ccdd15da0168e83f2c76c6393",
        )

    def test_paths_are_quoted_and_prefix_is_applied_once(self):
        cfg = object_storage._Config(
            endpoint="https://storage.yandexcloud.net",
            bucket="demo-bucket",
            key_id="id",
            secret="secret",
            region="ru-central1",
            prefix="media",
        )
        self.assertEqual(
            object_storage._object_url("clips/Клип 1.mp4", cfg),
            "https://storage.yandexcloud.net/demo-bucket/media/clips/"
            "%D0%9A%D0%BB%D0%B8%D0%BF%201.mp4",
        )
        self.assertEqual(
            object_storage._object_key("media/already.mp4", cfg),
            "media/already.mp4",
        )


if __name__ == "__main__":
    unittest.main()
