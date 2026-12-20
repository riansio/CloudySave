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

for required_file in server.js views.js package.json package-lock.json static/style.css; do
  if [[ ! -f "${SCRIPT_DIR}/${required_file}" ]]; then
    echo "Missing ${required_file}. Run install.sh from a complete CloudySave source directory." >&2
    exit 1
  fi
done

if ! command -v npm >/dev/null 2>&1; then
  echo "Node.js 22.5 or later and npm are required. Install them, then rerun this installer." >&2
  exit 1
fi

NODE_BIN=""
NODE_CANDIDATES=(/usr/bin/node /usr/local/bin/node)
NODE_CANDIDATES+=("$(command -v node || true)")
for candidate in "${NODE_CANDIDATES[@]}"; do
  if [[ ! -x "${candidate}" ]]; then
    continue
  fi
  if ! "${candidate}" -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 5)) process.exit(1)' >/dev/null 2>&1; then
    continue
  fi
  resolved_node="$(readlink -f "${candidate}" 2>/dev/null || printf '%s' "${candidate}")"
  case "${resolved_node}" in
    /root/*|/home/*)
      continue
      ;;
  esac
  NODE_BIN="${candidate}"
  break
done

if [[ -z "${NODE_BIN}" ]]; then
  echo "No system-wide Node.js 22.5+ executable was found. Install Node.js outside a user's home directory, then rerun this installer." >&2
  exit 1
fi

if ! id cloudysave >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    no_login_shell="$(command -v nologin || true)"
    if [[ -z "${no_login_shell}" ]]; then
      no_login_shell="/bin/false"
    fi
    useradd --system --home-dir "${DATA_DIR}" --shell "${no_login_shell}" cloudysave
  else
    echo "Could not create the cloudysave system account (useradd is unavailable)." >&2
    exit 1
  fi
fi

install -d -o root -g root -m 0755 "${APP_DIR}"
install -d -o cloudysave -g cloudysave -m 0750 "${DATA_DIR}" "${DATA_DIR}/files" "${DATA_DIR}/tmp"
install -d -o root -g cloudysave -m 0750 "${CONFIG_DIR}"
install -m 0644 "${SCRIPT_DIR}/server.js" "${SCRIPT_DIR}/views.js" "${SCRIPT_DIR}/package.json" "${SCRIPT_DIR}/package-lock.json" "${APP_DIR}/"
install -d -o root -g root -m 0755 "${APP_DIR}/static"
install -m 0644 "${SCRIPT_DIR}/static/style.css" "${APP_DIR}/static/style.css"

npm ci --omit=dev --prefix "${APP_DIR}"

if [[ ! -f "${CONFIG_DIR}/cloudysave.env" ]]; then
  umask 077
  printf 'CLOUDYSAVE_DATA_DIR=%s\nCLOUDYSAVE_COOKIE_SECURE=1\nCLOUDYSAVE_PORT=8080\n' \
    "${DATA_DIR}" > "${CONFIG_DIR}/cloudysave.env"
  chmod 0600 "${CONFIG_DIR}/cloudysave.env"
fi
chown root:cloudysave "${CONFIG_DIR}/cloudysave.env"
chmod 0640 "${CONFIG_DIR}/cloudysave.env"

if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
  cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<UNIT
[Unit]
Description=CloudySave private cloud storage
After=network.target

[Service]
Type=simple
User=cloudysave
Group=cloudysave
WorkingDirectory=${APP_DIR}
EnvironmentFile=${CONFIG_DIR}/cloudysave.env
ExecStart=${NODE_BIN} ${APP_DIR}/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${DATA_DIR}

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now "${SERVICE_NAME}"
  echo "CloudySave is running at http://127.0.0.1:8080."
  echo "Put an HTTPS reverse proxy in front of it before remote access."
  echo "Create the first administrator by opening the site through that proxy."
else
  cat > /usr/local/bin/cloudysave <<LAUNCHER
#!/usr/bin/env bash
set -euo pipefail
set -a
source /etc/cloudysave/cloudysave.env
set +a
cd /opt/cloudysave
exec "${NODE_BIN}" /opt/cloudysave/server.js
LAUNCHER
  chmod 0755 /usr/local/bin/cloudysave
  echo "CloudySave is installed. Start it with: sudo -u cloudysave cloudysave"
  echo "Put an HTTPS reverse proxy in front of it before remote access."
fi
