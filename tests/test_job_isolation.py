import json
import os
import shutil
import tempfile
import unittest
import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient

import luna.app as app_module
from luna import accounts
from luna.app import app
from luna.storage_manager import invalidate_storage_root_cache

PASSWORD = "test-password-123"
JOB_URL = "https://www.youtube.com/watch?v=abcdefghijk"


def _email() -> str:
    return f"iso-{uuid.uuid4().hex}@example.com"


def _register(client: TestClient, email: str) -> None:
    response = client.post(
        "/register",
        data={
            "email": email,
            "password": PASSWORD,
            "password_confirm": PASSWORD,
            "next": "/app",
        },
        follow_redirects=False,
    )
    assert response.status_code == 303, response.text


class JobIsolationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.output_dir = os.path.join(self.tmp.name, "output")
        os.makedirs(self.output_dir, exist_ok=True)
        self.vault_dir = tempfile.mkdtemp(prefix="luna-vault-")
        self.addCleanup(shutil.rmtree, self.vault_dir, True)

        for patcher in (
            patch.object(app_module, "OUTPUT_DIR", self.output_dir),
            patch.dict(os.environ, {"MEDIA_STORAGE_DIR": self.vault_dir}),
            patch.object(app_module, "external_url_problem", return_value=None),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        invalidate_storage_root_cache()

    def tearDown(self):
        for job_id in list(app_module.jobs):
            app_module.jobs.pop(job_id, None)
            app_module.job_requests.pop(job_id, None)
            app_module.job_cancel_events.pop(job_id, None)
            app_module.job_finished.discard(job_id)

    def _client(self, email=None) -> TestClient:
        client = TestClient(app)
        if email is not None:
            _register(client, email)
        return client

    def _user_id(self, email: str) -> int:
        user = accounts.get_user_by_email(email)
        assert user is not None
        return user.id

    def _create_job(self, client: TestClient) -> str:
        with patch.object(app_module, "_worker_process"):
            response = client.post(
                "/api/process", json={"url": JOB_URL, "action": "type_yt_video"}
            )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["job_id"]

    def _write_job_file(self, job_id: str, filename: str = "clip.mp4") -> None:
        folder = os.path.join(self.output_dir, job_id)
        os.makedirs(folder, exist_ok=True)
        with open(os.path.join(folder, filename), "wb") as f:
            f.write(b"media bytes")

    def _make_project(self, user_id, workspace: str, filename: str):
        source = os.path.join(self.tmp.name, filename)
        with open(source, "wb") as f:
            f.write(b"0" * 64)
        return app_module._save_project_to_vault(
            workspace_name=workspace,
            action="type_yt_video",
            platform="youtube",
            source_title=workspace,
            files_to_save=[{"file_path": source, "title": filename}],
            user_id=user_id,
        )

    def test_another_account_cannot_read_or_control_a_job(self):
        email_a, email_b = _email(), _email()
        a = self._client(email_a)
        b = self._client(email_b)
        job_id = self._create_job(a)
        self._write_job_file(job_id)
        self.assertEqual(app_module.jobs[job_id]["user_id"], self._user_id(email_a))

        self.assertEqual(a.get(f"/api/status/{job_id}").status_code, 200)
        self.assertEqual(a.get(f"/api/download-file/{job_id}/clip.mp4").status_code, 200)

        for method, path in (
            ("get", f"/api/status/{job_id}"),
            ("post", f"/api/cancel/{job_id}"),
            ("get", f"/api/download-file/{job_id}/clip.mp4"),
            ("get", f"/api/download-zip/{job_id}"),
        ):
            response = getattr(b, method)(path)
            self.assertEqual(response.status_code, 404, f"{method} {path}")
            self.assertEqual(response.json()["detail"], app_module.JOB_NOT_FOUND)

        self.assertEqual(a.post(f"/api/cancel/{job_id}").status_code, 200)

        job_file = os.path.join(self.output_dir, job_id, "clip.mp4")
        denied = b.post("/api/vault/open-file", json={"file_path": job_file})
        self.assertEqual(denied.status_code, 404)
        with patch.object(app_module, "_open_windows_explorer"):
            allowed = a.post("/api/vault/open-file", json={"file_path": job_file})
        self.assertEqual(allowed.status_code, 200)

    def test_project_lists_and_actions_are_scoped(self):
        email_a, email_b = _email(), _email()
        a = self._client(email_a)
        b = self._client(email_b)
        project_a = self._make_project(self._user_id(email_a), "Workspace A", "a.mp4")
        project_b = self._make_project(self._user_id(email_b), "Workspace B", "b.mp4")

        list_a = a.get("/api/vault/projects").json()["projects"]
        list_b = b.get("/api/vault/projects").json()["projects"]
        self.assertIn(project_a["project_id"], [p["project_id"] for p in list_a])
        self.assertNotIn(project_b["project_id"], [p["project_id"] for p in list_a])
        self.assertIn(project_b["project_id"], [p["project_id"] for p in list_b])
        self.assertNotIn(project_a["project_id"], [p["project_id"] for p in list_b])

        item_a = project_a["files"][0]["id"]
        self.assertEqual(
            b.patch(
                f"/api/vault/project/{project_a['project_id']}/rename",
                json={"new_name": "Stolen"},
            ).status_code,
            404,
        )
        self.assertEqual(
            b.delete(f"/api/vault/project/{project_a['project_id']}").status_code, 404
        )
        self.assertEqual(
            b.patch(
                f"/api/vault/item/{item_a}/rename",
                json={"new_name": "Stolen", "title_only": True},
            ).status_code,
            404,
        )
        self.assertEqual(b.delete(f"/api/vault/{item_a}").status_code, 404)
        self.assertEqual(
            a.patch(
                f"/api/vault/project/{project_a['project_id']}/rename",
                json={"new_name": "Workspace A2"},
            ).status_code,
            200,
        )

    def test_same_workspace_name_does_not_mix_accounts(self):
        email_a, email_b = _email(), _email()
        a = self._client(email_a)
        b = self._client(email_b)
        project_a = self._make_project(self._user_id(email_a), "Workspace 01", "a.mp4")
        project_b = self._make_project(self._user_id(email_b), "Workspace 01", "b.mp4")
        self.assertNotEqual(project_a["project_id"], project_b["project_id"])
        self.assertNotEqual(project_a["folder_path"], project_b["folder_path"])

        # A second save from B with the same requested name appends to B's own project.
        again = self._make_project(self._user_id(email_b), "Workspace 01", "b2.mp4")
        self.assertEqual(again["project_id"], project_b["project_id"])
        self.assertEqual(len(again["files"]), 2)

        ids_a = [p["project_id"] for p in a.get("/api/vault/projects").json()["projects"]]
        ids_b = [p["project_id"] for p in b.get("/api/vault/projects").json()["projects"]]
        self.assertIn(project_a["project_id"], ids_a)
        self.assertNotIn(project_b["project_id"], ids_a)
        self.assertIn(project_b["project_id"], ids_b)
        self.assertNotIn(project_a["project_id"], ids_b)

    def test_legacy_ownerless_job_and_project_stay_usable(self):
        a = self._client(_email())
        local = TestClient(app)
        job_id = self._create_job(local)
        self.assertIsNone(app_module.jobs[job_id]["user_id"])
        self.assertEqual(a.get(f"/api/status/{job_id}").status_code, 200)

        legacy = self._make_project(None, "Legacy Workspace", "legacy.mp4")
        ids = [p["project_id"] for p in a.get("/api/vault/projects").json()["projects"]]
        self.assertIn(legacy["project_id"], ids)

    def test_admin_sees_every_account(self):
        email_a, email_b, admin_email = _email(), _email(), _email()
        a = self._client(email_a)
        self._client(email_b)
        job_a = self._create_job(a)
        project_a = self._make_project(self._user_id(email_a), "Workspace A", "a.mp4")
        project_b = self._make_project(self._user_id(email_b), "Workspace B", "b.mp4")

        with patch.dict(os.environ, {"KLYPIX_ADMIN_EMAILS": admin_email}):
            admin = self._client(admin_email)
            self.assertEqual(admin.get(f"/api/status/{job_a}").status_code, 200)
            project_ids = [
                p["project_id"]
                for p in admin.get("/api/vault/projects").json()["projects"]
            ]
            self.assertIn(project_a["project_id"], project_ids)
            self.assertIn(project_b["project_id"], project_ids)

    def test_anonymous_local_mode_still_sees_and_controls_everything(self):
        with patch.dict(os.environ, {"KLYPIX_LOCK_API": ""}):
            local = self._client()
            job_id = self._create_job(local)
            self.assertIsNone(app_module.jobs[job_id]["user_id"])
            self.assertEqual(local.get(f"/api/status/{job_id}").status_code, 200)
            self.assertEqual(local.post(f"/api/cancel/{job_id}").status_code, 200)

            source = os.path.join(self.tmp.name, "local.mp4")
            with open(source, "wb") as f:
                f.write(b"0" * 32)
            app_module._save_project_to_vault(
                workspace_name="Local Workspace",
                action="type_yt_video",
                platform="youtube",
                source_title="Local Workspace",
                files_to_save=[{"file_path": source, "title": "local.mp4"}],
            )
            names = [
                p["workspace_name"]
                for p in local.get("/api/vault/projects").json()["projects"]
            ]
            self.assertIn("Local Workspace", names)

    def test_retry_by_another_account_is_refused_and_keeps_the_owner(self):
        email_a, email_b = _email(), _email()
        a = self._client(email_a)
        b = self._client(email_b)
        job_id = self._create_job(a)
        request = app_module.ProcessRequest(url=JOB_URL, action="type_yt_video").model_dump()
        app_module.job_requests[job_id] = request
        app_module.job_finished.add(job_id)
        app_module.jobs[job_id].update(status="failed", error="boom")

        refused = b.post(f"/api/retry/{job_id}")
        self.assertEqual(refused.status_code, 404)
        self.assertEqual(app_module.jobs[job_id]["user_id"], self._user_id(email_a))

        with patch.object(app_module, "_worker_process"):
            allowed = a.post(f"/api/retry/{job_id}")
        self.assertEqual(allowed.status_code, 200, allowed.text)
        self.assertEqual(app_module.jobs[job_id]["user_id"], self._user_id(email_a))

    def test_restored_owned_job_keeps_its_owner(self):
        email_a, email_b = _email(), _email()
        a = self._client(email_a)
        b = self._client(email_b)
        job_id = "beef1234"
        folder = os.path.join(self.output_dir, job_id)
        os.makedirs(folder)
        with open(os.path.join(folder, "job.json"), "w") as f:
            json.dump(
                {
                    "job": {
                        "id": job_id,
                        "status": "completed",
                        "user_id": self._user_id(email_a),
                        "logs": [],
                        "results": [],
                    },
                    "request": {"url": JOB_URL, "action": "type_yt_video"},
                },
                f,
            )
        self.assertEqual(app_module._restore_jobs(), 1)
        self.assertEqual(app_module.jobs[job_id]["user_id"], self._user_id(email_a))
        self.assertEqual(a.get(f"/api/status/{job_id}").status_code, 200)
        self.assertEqual(b.get(f"/api/status/{job_id}").status_code, 404)

    def test_restored_legacy_job_has_no_owner(self):
        job_id = "abcd1234"
        folder = os.path.join(self.output_dir, job_id)
        os.makedirs(folder)
        with open(os.path.join(folder, "job.json"), "w") as f:
            json.dump(
                {
                    "job": {"id": job_id, "status": "completed", "logs": [], "results": []},
                    "request": {"url": JOB_URL, "action": "type_yt_video"},
                },
                f,
            )
        self.assertEqual(app_module._restore_jobs(), 1)
        self.assertIn("user_id", app_module.jobs[job_id])
        self.assertIsNone(app_module.jobs[job_id]["user_id"])
        self.assertEqual(TestClient(app).get(f"/api/status/{job_id}").status_code, 200)


if __name__ == "__main__":
    unittest.main()
