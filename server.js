const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const express = require("express");
const multer = require("multer");

const {
  renderAdmin,
  renderDashboard,
  renderError,
  renderLogin,
  renderSetup,
} = require("./views");

const GIB = 1024 ** 3;
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,32}$/;
const MAX_UPLOAD_BYTES = 10 * GIB;

function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function verifyPassword(password, storedHash) {
  const [algorithm, saltText, hashText] = storedHash.split("$");
  if (algorithm !== "scrypt" || !saltText || !hashText) return false;
  const salt = Buffer.from(saltText, "base64url");
  const expected = Buffer.from(hashText, "base64url");
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function readCookie(request, name) {
  const prefix = `${name}=`;
  const part = (request.headers.cookie || "").split(";").map((item) => item.trim()).find((item) => item.startsWith(prefix));
  return part ? part.slice(prefix.length) : null;
}

function setSessionCookie(response, token, secure) {
  response.setHeader(
    "Set-Cookie",
    `cloudysave_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_SECONDS}${secure ? "; Secure" : ""}`,
  );
}

function clearSessionCookie(response, secure) {
  response.setHeader(
    "Set-Cookie",
    `cloudysave_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`,
  );
}

function createApp(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.CLOUDYSAVE_DATA_DIR || path.join(__dirname, "data"));
  const filesDir = path.join(dataDir, "files");
  const temporaryDir = path.join(dataDir, "tmp");
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o750 });
  fs.mkdirSync(temporaryDir, { recursive: true, mode: 0o700 });

  const database = new DatabaseSync(path.join(dataDir, "cloudysave.sqlite3"));
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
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
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      csrf_token TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  `);
  fs.chmodSync(path.join(dataDir, "cloudysave.sqlite3"), 0o600);

  const app = express();
  const secureCookies = options.secureCookies ?? process.env.CLOUDYSAVE_COOKIE_SECURE === "1";
  const uploadMiddleware = multer({
    dest: temporaryDir,
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  });

  app.disable("x-powered-by");
  app.use(express.urlencoded({ extended: false, limit: "64kb" }));
  app.use(express.static(path.join(__dirname, "static"), { index: false, dotfiles: "deny" }));

  function newSession(userId, response) {
    const token = crypto.randomBytes(32).toString("base64url");
    const csrfToken = crypto.randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + SESSION_SECONDS * 1000;
    database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
    database.prepare(
      "INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)",
    ).run(tokenHash(token), userId, csrfToken, expiresAt);
    setSessionCookie(response, token, secureCookies);
    return { token_hash: tokenHash(token), csrf_token: csrfToken, user_id: userId };
  }

  app.use((request, response, next) => {
    const token = readCookie(request, "cloudysave_session");
    const stored = token
      ? database.prepare(
        "SELECT token_hash, user_id, csrf_token, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?",
      ).get(tokenHash(token), Date.now())
      : null;
    request.session = stored || null;
    request.user = stored?.user_id
      ? database.prepare("SELECT id, username, role, quota_bytes FROM users WHERE id = ?").get(stored.user_id) || null
      : null;

    if (!request.session && request.method === "GET" && ["/login", "/setup"].includes(request.path)) {
      request.session = newSession(null, response);
    }
    next();
  });

  function validCsrf(request) {
    const expected = Buffer.from(request.session?.csrf_token || "");
    const submitted = Buffer.from(request.body?.csrf_token || "");
    return expected.length > 0
      && expected.length === submitted.length
      && crypto.timingSafeEqual(expected, submitted);
  }

  function csrfGuard(request, response, next) {
    if (!validCsrf(request)) {
      response.status(400).send(renderError(400, "Invalid or missing form token."));
      return;
    }
    next();
  }

  app.use((request, response, next) => {
    if (request.method === "POST" && request.path !== "/upload") {
      csrfGuard(request, response, next);
      return;
    }
    next();
  });

  function isSetupComplete() {
    return Boolean(database.prepare("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").get());
  }

  function requireLogin(request, response, next) {
    if (!request.user) {
      response.redirect("/login");
      return;
    }
    next();
  }

  function requireAdmin(request, response, next) {
    if (!request.user) {
      response.redirect("/login");
      return;
    }
    if (request.user.role !== "admin") {
      response.status(403).send(renderError(403, "Administrator access is required."));
      return;
    }
    next();
  }

  function noticeFrom(request) {
    const message = typeof request.query.message === "string" ? request.query.message : "";
    const type = request.query.type === "error" ? "error" : "success";
    return message ? { message, type } : null;
  }

  function redirectNotice(response, destination, message, type = "success") {
    response.redirect(`${destination}?type=${type}&message=${encodeURIComponent(message)}`);
  }

  function usedBytes(userId) {
    return database.prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM files WHERE owner_id = ?",
    ).get(userId).total;
  }

  function diskFreeBytes() {
    const stats = fs.statfsSync(dataDir);
    return stats.bavail * stats.bsize;
  }

  function quotaFromBody(body) {
    if (body.quota_mode === "unlimited") return null;
    if (body.quota_mode !== "limited") throw new Error("Choose a valid storage limit.");
    const quotaGiB = Number(body.quota_gib);
    if (!Number.isSafeInteger(quotaGiB)
      || quotaGiB < 1
      || quotaGiB > Math.floor(Number.MAX_SAFE_INTEGER / GIB)) {
      throw new Error("Enter a valid whole-number storage limit of at least 1 GiB.");
    }
    return quotaGiB * GIB;
  }

  function isValidUsername(username) {
    return USERNAME_PATTERN.test(username);
  }

  app.get("/", (request, response) => {
    if (!isSetupComplete()) return response.redirect("/setup");
    if (!request.user) return response.redirect("/login");
    return response.redirect(request.user.role === "admin" ? "/admin" : "/dashboard");
  });

  app.get("/setup", (request, response) => {
    if (isSetupComplete()) return response.redirect("/login");
    response.send(renderSetup(request.session.csrf_token, noticeFrom(request)));
  });

  app.post("/setup", (request, response) => {
    if (isSetupComplete()) return response.redirect("/login");
    const username = String(request.body.username || "").trim();
    const password = String(request.body.password || "");
    if (!isValidUsername(username)) {
      return redirectNotice(response, "/setup", "Use a 3–32 character username containing letters, numbers, dots, underscores, or hyphens.", "error");
    }
    if (password.length < 12) {
      return redirectNotice(response, "/setup", "Use a password with at least 12 characters.", "error");
    }

    database.exec("BEGIN IMMEDIATE");
    try {
      if (isSetupComplete()) {
        database.exec("ROLLBACK");
        return response.redirect("/login");
      }
      const result = database.prepare(
        "INSERT INTO users (username, password_hash, role, quota_bytes) VALUES (?, ?, 'admin', NULL)",
      ).run(username, hashPassword(password));
      database.exec("COMMIT");
      request.session = newSession(Number(result.lastInsertRowid), response);
      return response.redirect("/admin");
    } catch (error) {
      database.exec("ROLLBACK");
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        return redirectNotice(response, "/setup", "That username is already in use.", "error");
      }
      throw error;
    }
  });

  app.get("/login", (request, response) => {
    if (!isSetupComplete()) return response.redirect("/setup");
    if (request.user) return response.redirect(request.user.role === "admin" ? "/admin" : "/dashboard");
    response.send(renderLogin(request.session.csrf_token, noticeFrom(request)));
  });

  app.post("/login", (request, response) => {
    if (!isSetupComplete()) return response.redirect("/setup");
    const username = String(request.body.username || "").trim();
    const password = String(request.body.password || "");
    const user = database.prepare(
      "SELECT id, password_hash, role FROM users WHERE username = ?",
    ).get(username);
    if (!user || !verifyPassword(password, user.password_hash)) {
      return redirectNotice(response, "/login", "The username or password is incorrect.", "error");
    }
    if (request.session) {
      database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(request.session.token_hash);
    }
    request.session = newSession(user.id, response);
    return response.redirect(user.role === "admin" ? "/admin" : "/dashboard");
  });

  app.post("/logout", requireLogin, (request, response) => {
    database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(request.session.token_hash);
    clearSessionCookie(response, secureCookies);
    response.redirect("/login");
  });

  app.get("/dashboard", requireLogin, (request, response) => {
    const files = database.prepare(
      "SELECT id, original_name, size_bytes, created_at FROM files WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC",
    ).all(request.user.id);
    response.send(renderDashboard({
      user: request.user,
      csrf: request.session.csrf_token,
      files,
      used: usedBytes(request.user.id),
      quota: request.user.quota_bytes,
      diskFree: diskFreeBytes(),
      notice: noticeFrom(request),
    }));
  });

  app.post("/upload", requireLogin, uploadMiddleware.single("file"), (request, response, next) => {
    if (!validCsrf(request)) {
      if (request.file) fs.rmSync(request.file.path, { force: true });
      response.status(400).send(renderError(400, "Invalid or missing form token."));
      return;
    }
    if (!request.file) {
      return redirectNotice(response, "/dashboard", "Choose a file to upload.", "error");
    }
    const originalName = path.basename(request.file.originalname.replace(/\\/g, "/"))
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 255);
    if (!originalName || originalName === "." || originalName === "..") {
      fs.rmSync(request.file.path, { force: true });
      return redirectNotice(response, "/dashboard", "That filename is not supported.", "error");
    }

    const quota = request.user.quota_bytes;
    const size = request.file.size;
    if (quota !== null && usedBytes(request.user.id) + size > quota) {
      fs.rmSync(request.file.path, { force: true });
      return redirectNotice(response, "/dashboard", "This upload would exceed your storage limit.", "error");
    }
    if (size > diskFreeBytes()) {
      fs.rmSync(request.file.path, { force: true });
      return redirectNotice(response, "/dashboard", "The server is out of free storage space.", "error");
    }

    const fileId = crypto.randomUUID();
    const userDir = path.join(filesDir, String(request.user.id));
    const destination = path.join(userDir, fileId);
    fs.mkdirSync(userDir, { recursive: true, mode: 0o750 });
    try {
      database.exec("BEGIN IMMEDIATE");
      if (quota !== null && usedBytes(request.user.id) + size > quota) {
        database.exec("ROLLBACK");
        fs.rmSync(request.file.path, { force: true });
        return redirectNotice(response, "/dashboard", "This upload would exceed your storage limit.", "error");
      }
      if (size > diskFreeBytes()) {
        database.exec("ROLLBACK");
        fs.rmSync(request.file.path, { force: true });
        return redirectNotice(response, "/dashboard", "The server is out of free storage space.", "error");
      }
      fs.renameSync(request.file.path, destination);
      fs.chmodSync(destination, 0o600);
      database.prepare(
        "INSERT INTO files (id, owner_id, original_name, stored_name, size_bytes) VALUES (?, ?, ?, ?, ?)",
      ).run(fileId, request.user.id, originalName, fileId, size);
      database.exec("COMMIT");
    } catch (error) {
      if (database.isTransaction) database.exec("ROLLBACK");
      fs.rmSync(request.file.path, { force: true });
      fs.rmSync(destination, { force: true });
      next(error);
      return;
    }
    return redirectNotice(response, "/dashboard", `${originalName} uploaded successfully.`);
  });

  app.get("/files/:id", requireLogin, (request, response) => {
    const file = database.prepare(
      "SELECT original_name, stored_name FROM files WHERE id = ? AND owner_id = ?",
    ).get(request.params.id, request.user.id);
    if (!file) return response.status(404).send(renderError(404, "File not found."));
    const filePath = path.join(filesDir, String(request.user.id), file.stored_name);
    if (!fs.existsSync(filePath)) return response.status(404).send(renderError(404, "File not found."));
    return response.download(filePath, file.original_name);
  });

  app.post("/files/:id/delete", requireLogin, (request, response) => {
    const file = database.prepare(
      "SELECT stored_name FROM files WHERE id = ? AND owner_id = ?",
    ).get(request.params.id, request.user.id);
    if (!file) return response.status(404).send(renderError(404, "File not found."));
    const filePath = path.join(filesDir, String(request.user.id), file.stored_name);
    fs.rmSync(filePath, { force: true });
    database.prepare("DELETE FROM files WHERE id = ? AND owner_id = ?").run(request.params.id, request.user.id);
    return redirectNotice(response, "/dashboard", "File deleted.");
  });

  app.get("/admin", requireAdmin, (request, response) => {
    const users = database.prepare(
      "SELECT users.id, users.username, users.role, users.quota_bytes, users.created_at, COALESCE(SUM(files.size_bytes), 0) AS used_bytes FROM users LEFT JOIN files ON files.owner_id = users.id GROUP BY users.id ORDER BY users.created_at, users.id",
    ).all();
    response.send(renderAdmin({
      user: request.user,
      csrf: request.session.csrf_token,
      users,
      diskFree: diskFreeBytes(),
      notice: noticeFrom(request),
    }));
  });

  app.post("/admin", requireAdmin, (request, response) => {
    const action = String(request.body.action || "");
    if (action === "create") {
      const username = String(request.body.username || "").trim();
      const password = String(request.body.password || "");
      const role = String(request.body.role || "");
      let quota;
      try {
        quota = quotaFromBody(request.body);
      } catch (error) {
        return redirectNotice(response, "/admin", error.message, "error");
      }
      if (!isValidUsername(username)) return redirectNotice(response, "/admin", "Enter a valid username (3–32 letters, numbers, ., _, or -).", "error");
      if (password.length < 12) return redirectNotice(response, "/admin", "Use a password with at least 12 characters.", "error");
      if (!["admin", "user"].includes(role)) return redirectNotice(response, "/admin", "Choose a valid account role.", "error");
      try {
        database.prepare(
          "INSERT INTO users (username, password_hash, role, quota_bytes) VALUES (?, ?, ?, ?)",
        ).run(username, hashPassword(password), role, quota);
      } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_UNIQUE") return redirectNotice(response, "/admin", "That username is already in use.", "error");
        throw error;
      }
      return redirectNotice(response, "/admin", `Account ${username} created.`);
    }

    if (action === "update") {
      const userId = Number(request.body.user_id);
      const role = String(request.body.role || "");
      let quota;
      try {
        quota = quotaFromBody(request.body);
      } catch (error) {
        return redirectNotice(response, "/admin", error.message, "error");
      }
      if (!Number.isSafeInteger(userId) || userId < 1) return redirectNotice(response, "/admin", "Choose a valid account.", "error");
      if (!["admin", "user"].includes(role)) return redirectNotice(response, "/admin", "Choose a valid account role.", "error");

      database.exec("BEGIN IMMEDIATE");
      try {
        const target = database.prepare("SELECT id, role FROM users WHERE id = ?").get(userId);
        if (!target) {
          database.exec("ROLLBACK");
          return redirectNotice(response, "/admin", "That account no longer exists.", "error");
        }
        if (target.role === "admin" && role !== "admin") {
          const admins = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count;
          if (admins <= 1) {
            database.exec("ROLLBACK");
            return redirectNotice(response, "/admin", "CloudySave must always have at least one administrator.", "error");
          }
        }
        database.prepare("UPDATE users SET role = ?, quota_bytes = ? WHERE id = ?").run(role, quota, userId);
        database.exec("COMMIT");
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK");
        throw error;
      }
      return redirectNotice(response, "/admin", "Account settings updated.");
    }

    if (action === "delete") {
      const userId = Number(request.body.user_id);
      if (!Number.isSafeInteger(userId) || userId < 1) return redirectNotice(response, "/admin", "Choose a valid account.", "error");
      if (userId === request.user.id) return redirectNotice(response, "/admin", "You cannot delete the account you are currently using.", "error");

      database.exec("BEGIN IMMEDIATE");
      try {
        const target = database.prepare("SELECT id, role FROM users WHERE id = ?").get(userId);
        if (!target) {
          database.exec("ROLLBACK");
          return redirectNotice(response, "/admin", "That account no longer exists.", "error");
        }
        if (target.role === "admin") {
          const admins = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get().count;
          if (admins <= 1) {
            database.exec("ROLLBACK");
            return redirectNotice(response, "/admin", "CloudySave must always have at least one administrator.", "error");
          }
        }
        fs.rmSync(path.join(filesDir, String(userId)), { recursive: true, force: true });
        database.prepare("DELETE FROM users WHERE id = ?").run(userId);
        database.exec("COMMIT");
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK");
        throw error;
      }
      return redirectNotice(response, "/admin", "Account deleted.");
    }
    return redirectNotice(response, "/admin", "Choose a valid account action.", "error");
  });

  app.use((error, request, response, _next) => {
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      return redirectNotice(response, "/dashboard", "That upload exceeds the 10 GiB per-request limit.", "error");
    }
    console.error(error);
    return response.status(500).send(renderError(500, "CloudySave encountered an unexpected error."));
  });

  app.locals.close = () => database.close();
  return app;
}

if (require.main === module) {
  const app = createApp();
  const port = Number(process.env.CLOUDYSAVE_PORT || 8080);
  const server = app.listen(port, "127.0.0.1", () => {
    console.log(`CloudySave listening on http://127.0.0.1:${port}`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => server.close(() => {
      app.locals.close();
      process.exit(0);
    }));
  }
}

module.exports = { createApp };
