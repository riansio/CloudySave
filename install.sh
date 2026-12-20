#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/cloudysave"
DATA_DIR="/var/lib/cloudysave"
CONFIG_DIR="/etc/cloudysave"
SERVICE_NAME="cloudysave"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this installer as root: sudo $0" >&2
  exit 1
fi

for required_file in app.py requirements.txt templates/base.html static/style.css; do
  if [[ ! -f "${SCRIPT_DIR}/${required_file}" ]]; then
    echo "Missing ${required_file}. Run install.sh from a complete CloudySave source directory." >&2
    exit 1
  fi
done

if ! command -v python3 >/dev/null 2>&1; then
  echo "Python 3 is required. Install Python 3 and its venv module, then rerun this installer." >&2
  exit 1
fi

if ! id cloudysave >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --home-dir "${DATA_DIR}" --shell /usr/sbin/nologin cloudysave
  else
    echo "Could not create the cloudysave system account (useradd is unavailable)." >&2
    exit 1
  fi
fi

install -d -o root -g root -m 0755 "${APP_DIR}"
install -d -o cloudysave -g cloudysave -m 0750 "${DATA_DIR}" "${DATA_DIR}/files"
install -d -o root -g cloudysave -m 0750 "${CONFIG_DIR}"
install -m 0644 "${SCRIPT_DIR}/app.py" "${APP_DIR}/app.py"
install -m 0644 "${SCRIPT_DIR}/requirements.txt" "${APP_DIR}/requirements.txt"
install -d -o root -g root -m 0755 "${APP_DIR}/templates" "${APP_DIR}/static"
install -m 0644 "${SCRIPT_DIR}"/templates/*.html "${APP_DIR}/templates/"
install -m 0644 "${SCRIPT_DIR}/static/style.css" "${APP_DIR}/static/style.css"

if [[ ! -x "${APP_DIR}/venv/bin/gunicorn" ]]; then
  python3 -m venv "${APP_DIR}/venv" || {
    echo "Creating a Python virtual environment failed. Install python3-venv (or your distribution's equivalent)." >&2
    exit 1
  }
fi
"${APP_DIR}/venv/bin/pip" install -r "${APP_DIR}/requirements.txt"

if [[ ! -f "${CONFIG_DIR}/cloudysave.env" ]]; then
  secret="$("${APP_DIR}/venv/bin/python" -c 'import secrets; print(secrets.token_hex(32))')"
  umask 077
  printf 'CLOUDYSAVE_DATA_DIR=%s\nCLOUDYSAVE_SECRET_KEY=%s\nCLOUDYSAVE_COOKIE_SECURE=1\n' \
    "${DATA_DIR}" "${secret}" > "${CONFIG_DIR}/cloudysave.env"
  chmod 0600 "${CONFIG_DIR}/cloudysave.env"
fi
chown root:cloudysave "${CONFIG_DIR}/cloudysave.env"
chmod 0640 "${CONFIG_DIR}/cloudysave.env"

if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
  cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<'UNIT'
[Unit]
Description=CloudySave private cloud storage
After=network.target

[Service]
Type=simple
User=cloudysave
Group=cloudysave
WorkingDirectory=/opt/cloudysave
EnvironmentFile=/etc/cloudysave/cloudysave.env
ExecStart=/opt/cloudysave/venv/bin/gunicorn --workers 2 --bind 127.0.0.1:8080 --access-logfile - --error-logfile - app:app
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/cloudysave

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now "${SERVICE_NAME}"
  echo "CloudySave is running at http://127.0.0.1:8080."
  echo "Put an HTTPS reverse proxy in front of it before remote access."
  echo "Create the first administrator by opening the site through that proxy."
else
  cat > /usr/local/bin/cloudysave <<'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail
set -a
source /etc/cloudysave/cloudysave.env
set +a
cd /opt/cloudysave
exec /opt/cloudysave/venv/bin/gunicorn --workers 2 --bind 127.0.0.1:8080 --access-logfile - --error-logfile - app:app
LAUNCHER
  chmod 0755 /usr/local/bin/cloudysave
  echo "CloudySave is installed. Start it with: sudo -u cloudysave cloudysave"
  echo "Put an HTTPS reverse proxy in front of it before remote access."
fi
