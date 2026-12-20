const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createApp } = require("../server");

async function createClient() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloudysave-test-"));
  const app = createApp({ dataDir, secureCookies: false });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    app,
    dataDir,
    ...createBrowser(baseUrl),
    newBrowser: () => createBrowser(baseUrl),
    async close() {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      app.locals.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function createBrowser(baseUrl) {
  let cookie = "";

  async function request(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (cookie) headers.set("cookie", cookie);
    const response = await fetch(`${baseUrl}${url}`, {
      ...options,
      headers,
      redirect: "manual",
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    return response;
  }

  async function csrf() {
    const response = await request("/admin");
    const html = await response.text();
    const token = html.match(/name="csrf_token" value="([^"]+)"/)?.[1];
    assert.ok(token, "form should contain a CSRF token");
    return token;
  }

  async function post(url, values) {
    return request(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(values),
    });
  }

  return { request, csrf, post };
}

async function createAdmin(client) {
  const response = await client.request("/setup");
  const html = await response.text();
  const csrf = html.match(/name="csrf_token" value="([^"]+)"/)?.[1];
  assert.ok(csrf);
  const created = await client.post("/setup", {
    csrf_token: csrf,
    username: "owner",
    password: "correct horse battery",
  });
  return created;
}

test("first admin setup closes and signs the administrator into the panel", async (t) => {
  const client = await createClient();
  t.after(() => client.close());

  const created = await createAdmin(client);
  assert.equal(created.status, 302);
  assert.equal(created.headers.get("location"), "/admin");
  assert.equal((await client.request("/admin")).status, 200);
  assert.equal((await client.request("/setup")).headers.get("location"), "/login");
  assert.equal((await client.request("/logout", { method: "POST" })).status, 400);
});

test("users can upload and download private files; deleting an account removes its files", async (t) => {
  const admin = await createClient();
  const user = admin.newBrowser();
  t.after(() => admin.close());

  const adminSetup = await createAdmin(admin);
  assert.equal(adminSetup.status, 302);
  const adminCsrf = await admin.csrf();
  await admin.post("/admin", {
    csrf_token: adminCsrf,
    action: "create",
    username: "reader",
    password: "correct horse battery",
    role: "user",
    quota_mode: "limited",
    quota_gib: "1",
  });

  const loginPage = await user.request("/login");
  const loginHtml = await loginPage.text();
  const loginCsrf = loginHtml.match(/name="csrf_token" value="([^"]+)"/)?.[1];
  const login = await user.post("/login", {
    csrf_token: loginCsrf,
    username: "reader",
    password: "correct horse battery",
  });
  assert.equal(login.status, 302, await login.text());

  const dashboardHtml = await (await user.request("/dashboard")).text();
  const uploadCsrf = dashboardHtml.match(/name="csrf_token" value="([^"]+)"/)?.[1];
  const form = new FormData();
  form.set("csrf_token", uploadCsrf);
  form.set("file", new Blob(["private data"]), "hello.txt");
  const uploaded = await user.request("/upload", { method: "POST", body: form });
  assert.equal(uploaded.status, 302, await uploaded.text());
  const updatedDashboard = await (await user.request("/dashboard")).text();
  assert.match(updatedDashboard, /hello\.txt/);
  const fileId = updatedDashboard.match(/href="\/files\/([a-f0-9-]+)"/)?.[1];
  assert.ok(fileId);

  const privateFile = await admin.request(`/files/${fileId}`);
  assert.equal(privateFile.status, 404);
  const userDirectory = path.join(admin.dataDir, "files", "2");
  assert.ok(fs.existsSync(userDirectory));

  const panelHtml = await (await admin.request("/admin")).text();
  const deleteCsrf = panelHtml.match(/name="csrf_token" value="([^"]+)"/)?.[1];
  const deleted = await admin.post("/admin", {
    csrf_token: deleteCsrf,
    action: "delete",
    user_id: "2",
  });
  assert.equal(deleted.status, 302);
  assert.equal(fs.existsSync(userDirectory), false);
});

test("administrators cannot set quotas below 1 GiB or remove the last admin", async (t) => {
  const client = await createClient();
  t.after(() => client.close());
  await createAdmin(client);

  let csrf = await client.csrf();
  const rejectedQuota = await client.post("/admin", {
    csrf_token: csrf,
    action: "create",
    username: "tiny",
    password: "correct horse battery",
    role: "user",
    quota_mode: "limited",
    quota_gib: "0",
  });
  let panel = await (await client.request(rejectedQuota.headers.get("location"))).text();
  assert.match(panel, /at least 1 GiB/);

  csrf = panel.match(/name="csrf_token" value="([^"]+)"/)?.[1];
  const rejectedRole = await client.post("/admin", {
    csrf_token: csrf,
    action: "update",
    user_id: "1",
    role: "user",
    quota_mode: "unlimited",
  });
  panel = await (await client.request(rejectedRole.headers.get("location"))).text();
  assert.match(panel, /at least one administrator/);
});
