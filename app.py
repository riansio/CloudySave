import hmac
import os
import re
import secrets
import shutil
import sqlite3
import uuid
from functools import wraps
from pathlib import Path

from flask import (
    Flask,
    abort,
    flash,
    g,
    redirect,
    render_template,
    request,
    send_file,
    session,
    url_for,
)
from werkzeug.security import check_password_hash, generate_password_hash
from werkzeug.utils import secure_filename

GIB = 1024**3
USERNAME_RE = re.compile(r"^[A-Za-z0-9._-]{3,32}$")
UPLOAD_CHUNK_SIZE = 1024 * 1024


def _session_key(data_dir: Path) -> str:
    configured_key = os.environ.get("CLOUDYSAVE_SECRET_KEY")
    if configured_key:
        return configured_key

    key_path = data_dir / ".secret_key"
    try:
        with key_path.open("x", encoding="ascii") as key_file:
            os.chmod(key_path, 0o600)
            key_file.write(secrets.token_hex(32))
    except FileExistsError:
        pass
    return key_path.read_text(encoding="ascii").strip()


def _connect(database: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(database, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def _initialize_database(database: Path) -> None:
    with _connect(database) as connection:
        connection.execute("PRAGMA journal_mode = WAL")
        connection.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
                quota_bytes INTEGER,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS files (
                id TEXT PRIMARY KEY,
                owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                original_name TEXT NOT NULL,
                stored_name TEXT NOT NULL,
                size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS files_owner_id_idx ON files(owner_id);
            """
        )


def create_app(test_config=None):
    app = Flask(__name__, instance_relative_config=True)
    default_data_dir = Path(
        os.environ.get("CLOUDYSAVE_DATA_DIR", Path(app.instance_path) / "data")
    ).expanduser()
    app.config.from_mapping(
        DATA_DIR=default_data_dir,
        MAX_CONTENT_LENGTH=10 * 1024**3,
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=os.environ.get("CLOUDYSAVE_COOKIE_SECURE") == "1",
        PERMANENT_SESSION_LIFETIME=60 * 60 * 24 * 7,
    )
    if test_config:
        app.config.update(test_config)

    data_dir = Path(app.config["DATA_DIR"]).expanduser().resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    files_dir = data_dir / "files"
    files_dir.mkdir(mode=0o750, exist_ok=True)
    app.config["DATA_DIR"] = data_dir
    app.config["FILES_DIR"] = files_dir
    app.config["DATABASE"] = data_dir / "cloudysave.sqlite3"
    app.secret_key = app.config.get("SECRET_KEY") or _session_key(data_dir)
    _initialize_database(app.config["DATABASE"])

    @app.before_request
    def load_user_and_check_csrf():
        g.user = None
        user_id = session.get("user_id")
        if user_id is not None:
            with _connect(app.config["DATABASE"]) as connection:
                g.user = connection.execute(
                    "SELECT id, username, role, quota_bytes FROM users WHERE id = ?",
                    (user_id,),
                ).fetchone()
            if g.user is None:
                session.clear()

        if request.method == "POST":
            submitted_token = request.form.get("csrf_token", "")
            session_token = session.get("csrf_token", "")
            if not session_token or not hmac.compare_digest(
                submitted_token, session_token
            ):
                abort(400, description="Invalid or missing form token.")

    @app.context_processor
    def inject_template_helpers():
        def csrf_token():
            if "csrf_token" not in session:
                session["csrf_token"] = secrets.token_urlsafe(32)
            return session["csrf_token"]

        return {"csrf_token": csrf_token, "current_user": g.get("user")}

    def login_required(view):
        @wraps(view)
        def wrapped(*args, **kwargs):
            if g.user is None:
                return redirect(url_for("login"))
            return view(*args, **kwargs)

        return wrapped

    def admin_required(view):
        @wraps(view)
        def wrapped(*args, **kwargs):
            if g.user is None:
                return redirect(url_for("login"))
            if g.user["role"] != "admin":
                abort(403)
            return view(*args, **kwargs)

        return wrapped

    def has_admin():
        with _connect(app.config["DATABASE"]) as connection:
            return (
                connection.execute(
                    "SELECT 1 FROM users WHERE role = 'admin' LIMIT 1"
                ).fetchone()
                is not None
            )

    def used_bytes(connection, user_id):
        row = connection.execute(
            "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM files WHERE owner_id = ?",
            (user_id,),
        ).fetchone()
        return row["total"]

    def quota_from_form():
        mode = request.form.get("quota_mode", "")
        if mode == "unlimited":
            return None
        if mode != "limited":
            raise ValueError("Choose a valid storage limit.")
        try:
            quota_gib = int(request.form.get("quota_gib", ""))
        except ValueError as exc:
            raise ValueError("Enter a whole-number storage limit of at least 1 GiB.") from exc
        if quota_gib < 1:
            raise ValueError("Storage limits must be at least 1 GiB.")
        return quota_gib * GIB

    def valid_username(username):
        return bool(USERNAME_RE.fullmatch(username))

    @app.errorhandler(413)
    def upload_too_large(_error):
        flash("That upload exceeds the 10 GiB per-request limit.", "error")
        return redirect(url_for("dashboard"))

    @app.get("/")
    def index():
        if not has_admin():
            return redirect(url_for("setup"))
        if g.user is None:
            return redirect(url_for("login"))
        return redirect(url_for("dashboard"))

    @app.route("/setup", methods=["GET", "POST"])
    def setup():
        if has_admin():
            return redirect(url_for("login"))
        if request.method == "POST":
            username = request.form.get("username", "").strip()
            password = request.form.get("password", "")
            if not valid_username(username):
                flash(
                    "Use a 3–32 character username containing letters, numbers, dots, "
                    "underscores, or hyphens.",
                    "error",
                )
            elif len(password) < 12:
                flash("Use a password with at least 12 characters.", "error")
            else:
                with _connect(app.config["DATABASE"]) as connection:
                    connection.execute("BEGIN IMMEDIATE")
                    admin_exists = connection.execute(
                        "SELECT 1 FROM users WHERE role = 'admin' LIMIT 1"
                    ).fetchone()
                    if admin_exists:
                        return redirect(url_for("login"))
                    cursor = connection.execute(
                        "INSERT INTO users (username, password_hash, role, quota_bytes) "
                        "VALUES (?, ?, 'admin', NULL)",
                        (username, generate_password_hash(password)),
                    )
                    session.clear()
                    session["user_id"] = cursor.lastrowid
                    session.permanent = True
                    flash("Administrator account created. Welcome to CloudySave.", "success")
                    return redirect(url_for("admin_panel"))
        return render_template("setup.html")

    @app.route("/login", methods=["GET", "POST"])
    def login():
        if not has_admin():
            return redirect(url_for("setup"))
        if g.user is not None:
            return redirect(url_for("admin_panel" if g.user["role"] == "admin" else "dashboard"))
        if request.method == "POST":
            username = request.form.get("username", "").strip()
            password = request.form.get("password", "")
            with _connect(app.config["DATABASE"]) as connection:
                user = connection.execute(
                    "SELECT id, password_hash, role FROM users WHERE username = ?",
                    (username,),
                ).fetchone()
            if user is None or not check_password_hash(user["password_hash"], password):
                flash("The username or password is incorrect.", "error")
            else:
                session.clear()
                session["user_id"] = user["id"]
                session.permanent = True
                flash("You are signed in.", "success")
                return redirect(url_for("admin_panel" if user["role"] == "admin" else "dashboard"))
        return render_template("login.html")

    @app.post("/logout")
    @login_required
    def logout():
        session.clear()
        return redirect(url_for("login"))

    @app.get("/dashboard")
    @login_required
    def dashboard():
        with _connect(app.config["DATABASE"]) as connection:
            files = connection.execute(
                "SELECT id, original_name, size_bytes, created_at FROM files "
                "WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC",
                (g.user["id"],),
            ).fetchall()
            used = used_bytes(connection, g.user["id"])
        disk = shutil.disk_usage(app.config["DATA_DIR"])
        return render_template(
            "dashboard.html",
            files=files,
            used=used,
            quota=g.user["quota_bytes"],
            disk_free=disk.free,
        )

    @app.post("/upload")
    @login_required
    def upload():
        uploaded = request.files.get("file")
        if uploaded is None or not uploaded.filename:
            flash("Choose a file to upload.", "error")
            return redirect(url_for("dashboard"))
        filename = secure_filename(uploaded.filename)
        if not filename:
            flash("That filename is not supported.", "error")
            return redirect(url_for("dashboard"))

        user_dir = app.config["FILES_DIR"] / str(g.user["id"])
        user_dir.mkdir(mode=0o750, exist_ok=True)
        upload_id = uuid.uuid4().hex
        temporary_path = user_dir / f".{upload_id}.part"
        final_path = user_dir / upload_id
        size = 0
        with _connect(app.config["DATABASE"]) as connection:
            used = used_bytes(connection, g.user["id"])
        quota = g.user["quota_bytes"]

        try:
            with temporary_path.open("xb") as destination:
                while True:
                    chunk = uploaded.stream.read(UPLOAD_CHUNK_SIZE)
                    if not chunk:
                        break
                    size += len(chunk)
                    if quota is not None and used + size > quota:
                        raise ValueError("This upload would exceed your storage limit.")
                    if len(chunk) > shutil.disk_usage(app.config["DATA_DIR"]).free:
                        raise ValueError("The server is out of free storage space.")
                    destination.write(chunk)
                destination.flush()
                os.fsync(destination.fileno())
        except ValueError as exc:
            temporary_path.unlink(missing_ok=True)
            flash(str(exc), "error")
            return redirect(url_for("dashboard"))
        except OSError:
            temporary_path.unlink(missing_ok=True)
            raise

        try:
            with _connect(app.config["DATABASE"]) as connection:
                connection.execute("BEGIN IMMEDIATE")
                actual_used = used_bytes(connection, g.user["id"])
                if quota is not None and actual_used + size > quota:
                    raise ValueError("This upload would exceed your storage limit.")
                if size > shutil.disk_usage(app.config["DATA_DIR"]).free:
                    raise ValueError("The server is out of free storage space.")
                os.replace(temporary_path, final_path)
                connection.execute(
                    "INSERT INTO files (id, owner_id, original_name, stored_name, size_bytes) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (upload_id, g.user["id"], filename, upload_id, size),
                )
        except ValueError as exc:
            temporary_path.unlink(missing_ok=True)
            final_path.unlink(missing_ok=True)
            flash(str(exc), "error")
            return redirect(url_for("dashboard"))
        except (OSError, sqlite3.Error):
            temporary_path.unlink(missing_ok=True)
            final_path.unlink(missing_ok=True)
            raise
        finally:
            temporary_path.unlink(missing_ok=True)
        flash(f"{filename} uploaded successfully.", "success")
        return redirect(url_for("dashboard"))

    @app.get("/files/<file_id>")
    @login_required
    def download(file_id):
        with _connect(app.config["DATABASE"]) as connection:
            file_record = connection.execute(
                "SELECT original_name, stored_name FROM files WHERE id = ? AND owner_id = ?",
                (file_id, g.user["id"]),
            ).fetchone()
        if file_record is None:
            abort(404)
        path = app.config["FILES_DIR"] / str(g.user["id"]) / file_record["stored_name"]
        return send_file(path, as_attachment=True, download_name=file_record["original_name"])

    @app.post("/files/<file_id>/delete")
    @login_required
    def delete_file(file_id):
        with _connect(app.config["DATABASE"]) as connection:
            file_record = connection.execute(
                "SELECT stored_name FROM files WHERE id = ? AND owner_id = ?",
                (file_id, g.user["id"]),
            ).fetchone()
            if file_record is None:
                abort(404)
            path = app.config["FILES_DIR"] / str(g.user["id"]) / file_record["stored_name"]
            path.unlink(missing_ok=True)
            connection.execute(
                "DELETE FROM files WHERE id = ? AND owner_id = ?",
                (file_id, g.user["id"]),
            )
        flash("File deleted.", "success")
        return redirect(url_for("dashboard"))

    @app.route("/admin", methods=["GET", "POST"])
    @admin_required
    def admin_panel():
        if request.method == "POST":
            action = request.form.get("action", "")
            if action == "create":
                username = request.form.get("username", "").strip()
                password = request.form.get("password", "")
                role = request.form.get("role", "")
                try:
                    quota = quota_from_form()
                except ValueError as exc:
                    flash(str(exc), "error")
                else:
                    if not valid_username(username):
                        flash("Enter a valid username (3–32 letters, numbers, ., _, or -).", "error")
                    elif len(password) < 12:
                        flash("Use a password with at least 12 characters.", "error")
                    elif role not in ("admin", "user"):
                        flash("Choose a valid account role.", "error")
                    else:
                        try:
                            with _connect(app.config["DATABASE"]) as connection:
                                connection.execute(
                                    "INSERT INTO users (username, password_hash, role, quota_bytes) "
                                    "VALUES (?, ?, ?, ?)",
                                    (username, generate_password_hash(password), role, quota),
                                )
                            flash(f"Account {username} created.", "success")
                        except sqlite3.IntegrityError:
                            flash("That username is already in use.", "error")
            elif action == "update":
                try:
                    user_id = int(request.form.get("user_id", ""))
                    quota = quota_from_form()
                except ValueError as exc:
                    flash(str(exc), "error")
                else:
                    role = request.form.get("role", "")
                    if role not in ("admin", "user"):
                        flash("Choose a valid account role.", "error")
                    else:
                        with _connect(app.config["DATABASE"]) as connection:
                            connection.execute("BEGIN IMMEDIATE")
                            target = connection.execute(
                                "SELECT id, role FROM users WHERE id = ?", (user_id,)
                            ).fetchone()
                            if target is None:
                                flash("That account no longer exists.", "error")
                            elif target["role"] == "admin" and role != "admin":
                                admins = connection.execute(
                                    "SELECT COUNT(*) AS count FROM users WHERE role = 'admin'"
                                ).fetchone()["count"]
                                if admins <= 1:
                                    flash("CloudySave must always have at least one administrator.", "error")
                                else:
                                    connection.execute(
                                        "UPDATE users SET role = ?, quota_bytes = ? WHERE id = ?",
                                        (role, quota, user_id),
                                    )
                                    flash("Account settings updated.", "success")
                            else:
                                connection.execute(
                                    "UPDATE users SET role = ?, quota_bytes = ? WHERE id = ?",
                                    (role, quota, user_id),
                                )
                                flash("Account settings updated.", "success")
            elif action == "delete":
                try:
                    user_id = int(request.form.get("user_id", ""))
                except ValueError:
                    flash("Choose a valid account.", "error")
                else:
                    if user_id == g.user["id"]:
                        flash("You cannot delete the account you are currently using.", "error")
                    else:
                        with _connect(app.config["DATABASE"]) as connection:
                            connection.execute("BEGIN IMMEDIATE")
                            target = connection.execute(
                                "SELECT id, role FROM users WHERE id = ?", (user_id,)
                            ).fetchone()
                            if target is None:
                                flash("That account no longer exists.", "error")
                            elif target["role"] == "admin" and connection.execute(
                                "SELECT COUNT(*) AS count FROM users WHERE role = 'admin'"
                            ).fetchone()["count"] <= 1:
                                flash("CloudySave must always have at least one administrator.", "error")
                            else:
                                user_files = app.config["FILES_DIR"] / str(user_id)
                                if user_files.exists():
                                    shutil.rmtree(user_files)
                                connection.execute("DELETE FROM users WHERE id = ?", (user_id,))
                                flash("Account deleted.", "success")
            else:
                flash("Choose a valid account action.", "error")
            return redirect(url_for("admin_panel"))

        with _connect(app.config["DATABASE"]) as connection:
            users = connection.execute(
                "SELECT users.id, users.username, users.role, users.quota_bytes, "
                "users.created_at, COALESCE(SUM(files.size_bytes), 0) AS used_bytes "
                "FROM users LEFT JOIN files ON files.owner_id = users.id "
                "GROUP BY users.id ORDER BY users.created_at, users.id"
            ).fetchall()
        disk = shutil.disk_usage(app.config["DATA_DIR"])
        return render_template("admin.html", users=users, disk_free=disk.free)

    return app


app = create_app()

if __name__ == "__main__":
    app.run(host="127.0.0.1", port=5000)
