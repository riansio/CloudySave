import io
import tempfile
import unittest

from app import create_app


class CloudySaveTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.app = create_app(
            {
                "TESTING": True,
                "DATA_DIR": self.temp_dir.name,
                "SECRET_KEY": "test-key",
                "SESSION_COOKIE_SECURE": False,
            }
        )
        self.client = self.app.test_client()

    def tearDown(self):
        self.temp_dir.cleanup()

    def post_with_csrf(self, url, data):
        with self.client.session_transaction() as browser_session:
            token = browser_session.setdefault("csrf_token", "test-csrf")
        return self.client.post(url, data={**data, "csrf_token": token})

    def create_admin(self):
        self.client.get("/setup")
        with self.client.session_transaction() as browser_session:
            browser_session["csrf_token"] = "test-csrf"
        return self.post_with_csrf(
            "/setup",
            {"username": "owner", "password": "correct horse battery"},
        )

    def test_first_admin_setup_closes_and_admin_lands_in_panel(self):
        response = self.create_admin()
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers["Location"], "/admin")
        self.assertEqual(self.client.get("/setup").headers["Location"], "/login")
        self.assertEqual(self.client.get("/admin").status_code, 200)
        self.assertEqual(self.client.post("/logout").status_code, 400)

    def test_user_upload_is_private_and_can_be_downloaded(self):
        self.create_admin()
        self.post_with_csrf(
            "/admin",
            {
                "action": "create",
                "username": "reader",
                "password": "correct horse battery",
                "role": "user",
                "quota_mode": "limited",
                "quota_gib": "1",
            },
        )
        self.post_with_csrf("/logout", {})
        self.client.get("/login")
        with self.client.session_transaction() as browser_session:
            browser_session["csrf_token"] = "test-csrf"
        self.post_with_csrf(
            "/login", {"username": "reader", "password": "correct horse battery"}
        )
        response = self.post_with_csrf(
            "/upload",
            {"file": (io.BytesIO(b"private data"), "hello.txt")},
        )
        self.assertEqual(response.status_code, 302)
        dashboard = self.client.get("/dashboard")
        self.assertIn(b"hello.txt", dashboard.data)
        with self.app.app_context():
            from app import _connect

            with _connect(self.app.config["DATABASE"]) as connection:
                file_id = connection.execute("SELECT id FROM files").fetchone()["id"]
        with self.app.test_client() as other_client:
            other_client.get("/login")
            with other_client.session_transaction() as browser_session:
                browser_session["csrf_token"] = "another-csrf"
            other_client.post(
                "/login",
                data={
                    "csrf_token": "another-csrf",
                    "username": "owner",
                    "password": "correct horse battery",
                },
            )
            self.assertEqual(other_client.get(f"/files/{file_id}").status_code, 404)
            self.assertEqual(other_client.get("/admin").status_code, 200)
            user_files = self.app.config["FILES_DIR"] / "2"
            self.assertTrue(user_files.is_dir())
            with other_client.session_transaction() as browser_session:
                token = browser_session["csrf_token"]
            deleted = other_client.post(
                "/admin",
                data={"csrf_token": token, "action": "delete", "user_id": "2"},
            )
            self.assertEqual(deleted.status_code, 302)
            self.assertFalse(user_files.exists())

    def test_admin_cannot_set_sub_gib_quota_or_remove_last_admin(self):
        self.create_admin()
        response = self.post_with_csrf(
            "/admin",
            {
                "action": "create",
                "username": "tiny",
                "password": "correct horse battery",
                "role": "user",
                "quota_mode": "limited",
                "quota_gib": "0",
            },
        )
        self.assertEqual(response.status_code, 302)
        self.assertIn(b"at least 1 GiB", self.client.get("/admin").data)
        response = self.post_with_csrf(
            "/admin",
            {
                "action": "update",
                "user_id": "1",
                "role": "user",
                "quota_mode": "unlimited",
            },
        )
        self.assertEqual(response.status_code, 302)
        with self.app.app_context():
            from app import _connect

            with _connect(self.app.config["DATABASE"]) as connection:
                admin = connection.execute("SELECT role, quota_bytes FROM users").fetchone()
        self.assertEqual(admin["role"], "admin")
        self.assertIsNone(admin["quota_bytes"])


if __name__ == "__main__":
    unittest.main()
