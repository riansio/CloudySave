function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function gib(bytes) {
  return (bytes / (1024 ** 3)).toFixed(2);
}

function formatBytes(bytes) {
  if (bytes < 1024 ** 2) return `${bytes} bytes`;
  return `${(bytes / (1024 ** 2)).toFixed(2)} MiB`;
}

function layout(title, user, csrf, body, notice) {
  const nav = user
    ? `<nav class="topnav">${user.role === "admin" ? '<a href="/admin">Admin panel</a>' : ""}<span class="user-chip">${escapeHtml(user.username)}</span><form method="post" action="/logout"><input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}"><button class="text-button" type="submit">Sign out</button></form></nav>`
    : "";
  const message = notice
    ? `<div class="notice notice-${notice.type === "error" ? "error" : "success"}" role="status">${escapeHtml(notice.message)}</div>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#101523"><title>${escapeHtml(title)} · CloudySave</title><link rel="stylesheet" href="/style.css"></head>
<body><div class="ambient ambient-one"></div><div class="ambient ambient-two"></div><header class="topbar"><a class="brand" href="/"><span class="brand-mark">C</span><span>CloudySave</span></a>${nav}</header><main class="page">${message}${body}</main><footer class="footer">Your files, on your server.</footer></body></html>`;
}

function authPage(title, heading, description, csrf, submitLabel, fields, notice) {
  return layout(title, null, csrf, `<section class="auth-wrap"><div class="glass-card auth-card"><div class="eyebrow">${title === "First-time setup" ? "WELCOME TO YOUR CLOUD" : "YOUR PRIVATE CLOUD"}</div><h1>${heading}</h1><p class="muted">${description}</p><form method="post" class="form-stack"><input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}">${fields}<button class="button button-primary button-wide" type="submit">${submitLabel} <span>→</span></button></form>${title === "First-time setup" ? '<div class="setup-note"><span class="status-dot"></span>Setup closes automatically after the first admin is created.</div>' : ""}</div></section>`, notice);
}

function renderSetup(csrf, notice) {
  return authPage("First-time setup", "Make it yours.", "Create the first administrator account to set up your private CloudySave server.", csrf, "Create administrator", `<label>Administrator username<input name="username" required minlength="3" maxlength="32" autocomplete="username" pattern="[A-Za-z0-9._-]{3,32}" autofocus></label><label>Password <span class="label-hint">12 characters minimum</span><input name="password" type="password" required minlength="12" autocomplete="new-password"></label>`, notice);
}

function renderLogin(csrf, notice) {
  return authPage("Sign in", "Welcome back.", "Sign in to pick up where you left off.", csrf, "Sign in", `<label>Username<input name="username" required autocomplete="username" autofocus></label><label>Password<input name="password" type="password" required autocomplete="current-password"></label>`, notice);
}

function renderDashboard({ user, csrf, files, used, quota, diskFree, notice }) {
  const progress = quota ? Math.min((used / quota) * 100, 100) : 100;
  const storage = quota
    ? `${gib(used)} GiB / ${gib(quota)} GiB`
    : `${gib(used)} GiB / Unlimited`;
  const remaining = quota ? `${gib(Math.max(quota - used, 0))} GiB left` : "No user quota";
  const rows = files.length
    ? files.map((file) => `<div class="file-row"><span class="file-icon">▤</span><div class="file-info"><a href="/files/${encodeURIComponent(file.id)}">${escapeHtml(file.original_name)}</a><span>${formatBytes(file.size_bytes)} · ${escapeHtml(file.created_at)}</span></div><a class="icon-action" href="/files/${encodeURIComponent(file.id)}" aria-label="Download ${escapeHtml(file.original_name)}">↓</a><form method="post" action="/files/${encodeURIComponent(file.id)}/delete" onsubmit="return confirm('Delete this file?')"><input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}"><button class="icon-action delete-action" type="submit" aria-label="Delete ${escapeHtml(file.original_name)}">×</button></form></div>`).join("")
    : '<div class="empty-state"><span class="empty-icon">☁</span><h3>Your cloud is ready.</h3><p>Upload a file and it’ll be right here when you need it.</p></div>';

  return layout("My files", user, csrf, `<section class="welcome-row"><div><div class="eyebrow">YOUR PERSONAL CLOUD</div><h1>Your files, everywhere.</h1><p class="muted">A little space that’s all yours.</p></div><div class="storage-card glass-card"><div class="storage-heading"><span>YOUR STORAGE</span><span class="storage-number">${storage}</span></div><div class="progress-track"><div class="progress-fill ${quota ? "" : "progress-unlimited"}" style="width: ${progress}%"></div></div><div class="storage-foot"><span>${gib(diskFree)} GiB free on server</span><span>${remaining}</span></div></div></section><section class="glass-card upload-card"><div class="upload-copy"><span class="upload-icon">↑</span><div><h2>Add to your cloud</h2><p class="muted">Files up to 10 GiB per upload</p></div></div><form method="post" action="/upload" enctype="multipart/form-data" class="upload-form"><input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}"><label class="file-picker"><input type="file" name="file" required><span>Choose a file</span></label><button class="button button-primary" type="submit">Upload file <span>↑</span></button></form></section><section class="files-section"><div class="section-heading"><div><div class="eyebrow">YOUR LIBRARY</div><h2>Files <span class="count-pill">${files.length}</span></h2></div></div><div class="glass-card file-list">${rows}</div></section>`, notice);
}

function renderAdmin({ user, csrf, users, diskFree, notice }) {
  const accountRows = users.map((account) => {
    const limited = account.quota_bytes !== null;
    const quotaValue = limited ? Math.max(Math.floor(account.quota_bytes / (1024 ** 3)), 1) : 1;
    const deleteForm = account.id === user.id ? "" : `<form method="post" onsubmit="return confirm('Delete ${escapeHtml(account.username)} and all their stored files?')"><input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="delete"><input type="hidden" name="user_id" value="${account.id}"><button class="icon-action delete-action" type="submit" aria-label="Delete ${escapeHtml(account.username)}">×</button></form>`;
    return `<div class="account-row"><div class="avatar">${escapeHtml(account.username.slice(0, 1).toUpperCase())}</div><div class="account-identity"><strong>${escapeHtml(account.username)}</strong><span>${escapeHtml(account.role)}${account.id === user.id ? " · you" : ""}</span></div><div class="account-usage"><strong>${gib(account.used_bytes)} GiB</strong><span>used</span></div><form method="post" class="account-controls"><input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="update"><input type="hidden" name="user_id" value="${account.id}"><select name="role" aria-label="Role for ${escapeHtml(account.username)}"><option value="user" ${account.role === "user" ? "selected" : ""}>User</option><option value="admin" ${account.role === "admin" ? "selected" : ""}>Admin</option></select><div class="quota-controls"><select name="quota_mode" class="quota-mode" aria-label="Storage mode for ${escapeHtml(account.username)}"><option value="limited" ${limited ? "selected" : ""}>Limited</option><option value="unlimited" ${!limited ? "selected" : ""}>Unlimited</option></select><input name="quota_gib" type="number" value="${quotaValue}" min="1" step="1" aria-label="Quota in GiB for ${escapeHtml(account.username)}"></div><button class="button button-subtle" type="submit">Save</button></form>${deleteForm}</div>`;
  }).join("");

  const body = `<section class="welcome-row admin-welcome"><div><div class="eyebrow">CLOUD CONTROL</div><h1>Admin panel</h1><p class="muted">Manage accounts, permissions, and storage.</p></div><div class="glass-card server-card"><span class="server-dot"></span><div><span class="eyebrow">SERVER STORAGE</span><strong>${gib(diskFree)} GiB free</strong></div></div></section><section class="glass-card create-card"><div class="section-heading"><div><div class="eyebrow">NEW ACCOUNT</div><h2>Add someone to your cloud</h2></div></div><form method="post" class="create-user-form"><input type="hidden" name="csrf_token" value="${escapeHtml(csrf)}"><input type="hidden" name="action" value="create"><label>Username<input name="username" required minlength="3" maxlength="32" pattern="[A-Za-z0-9._-]{3,32}" autocomplete="off"></label><label>Temporary password<input name="password" type="password" required minlength="12" autocomplete="new-password"></label><label>Role<select name="role"><option value="user">User</option><option value="admin">Admin</option></select></label><label>Storage<select name="quota_mode" class="quota-mode"><option value="limited">Set limit</option><option value="unlimited">Use remaining space</option></select><input name="quota_gib" type="number" value="1" min="1" step="1" aria-label="Quota in GiB"></label><button class="button button-primary create-button" type="submit">Create account <span>+</span></button></form></section><section class="files-section"><div class="section-heading"><div><div class="eyebrow">PEOPLE & PERMISSIONS</div><h2>Accounts <span class="count-pill">${users.length}</span></h2></div></div><div class="glass-card account-list">${accountRows}</div></section><script>document.querySelectorAll(".quota-mode").forEach((select) => {const field = select.parentElement.querySelector('input[name="quota_gib"]');const updateQuotaField = () => {field.disabled = select.value === "unlimited";};select.addEventListener("change", updateQuotaField);updateQuotaField();});</script>`;
  return layout("Admin panel", user, csrf, body, notice);
}

function renderError(status, message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${status} · CloudySave</title><link rel="stylesheet" href="/style.css"></head><body><main class="page"><section class="glass-card auth-card"><div class="eyebrow">CLOUDYSAVE</div><h1>${status}</h1><p class="muted">${escapeHtml(message)}</p><a class="button button-primary" href="/">Go home →</a></section></main></body></html>`;
}

module.exports = {
  renderAdmin,
  renderDashboard,
  renderError,
  renderLogin,
  renderSetup,
};
