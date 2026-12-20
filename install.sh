#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/cloudysave"
DATA_DIR="/var/lib/cloudysave"
CONFIG_DIR="/etc/cloudysave"
SERVICE_NAME="cloudysave"
UNINSTALLER="/usr/local/bin/cloudysave-uninstall"
SOURCE_REF="${CLOUDYSAVE_REF:-refs/heads/main}"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this installer as root: sudo $0" >&2
  exit 1
fi

if [[ ! "${SOURCE_REF}" =~ ^[A-Za-z0-9._/-]+$ || "${SOURCE_REF}" == *..* || "${SOURCE_REF}" == /* || "${SOURCE_REF}" == */ ]]; then
  echo "CLOUDYSAVE_REF must be a branch or tag name (for example: refs/heads/main)." >&2
  exit 1
fi

if [[ "${SOURCE_REF}" != refs/heads/* && "${SOURCE_REF}" != refs/tags/* ]]; then
  SOURCE_REF="refs/heads/${SOURCE_REF}"
fi

if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
  echo "curl or wget is required to download CloudySave from GitHub." >&2
  exit 1
fi

SOURCE_TMP="$(mktemp -d "${TMPDIR:-/tmp}/cloudysave-install.XXXXXX")"
trap 'rm -rf -- "$SOURCE_TMP"' EXIT
SOURCE_ARCHIVE="${SOURCE_TMP}/source.tar.gz"
SOURCE_DIR="${SOURCE_TMP}/source"
mkdir -m 0700 "${SOURCE_DIR}"
SOURCE_URL="https://codeload.github.com/riansio/CloudySave/tar.gz/${SOURCE_REF}"

if command -v curl >/dev/null 2>&1; then
  curl --fail --location --silent --show-error --retry 3 "${SOURCE_URL}" --output "${SOURCE_ARCHIVE}"
else
  wget --quiet --tries=3 "${SOURCE_URL}" --output-document="${SOURCE_ARCHIVE}"
fi
tar -xzf "${SOURCE_ARCHIVE}" --strip-components=1 -C "${SOURCE_DIR}"

for required_file in server.js views.js package.json package-lock.json static/style.css uninstall.sh; do
  if [[ ! -f "${SOURCE_DIR}/${required_file}" ]]; then
    echo "The GitHub source is missing ${required_file}; refusing to install an incomplete app." >&2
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
install -m 0644 "${SOURCE_DIR}/server.js" "${SOURCE_DIR}/views.js" "${SOURCE_DIR}/package.json" "${SOURCE_DIR}/package-lock.json" "${APP_DIR}/"
install -d -o root -g root -m 0755 "${APP_DIR}/static"
install -m 0644 "${SOURCE_DIR}/static/style.css" "${APP_DIR}/static/style.css"
install -o root -g root -m 0755 "${SOURCE_DIR}/uninstall.sh" "${UNINSTALLER}"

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
  echo "To stop and remove it later, run: sudo cloudysave-uninstall"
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
  echo "To stop and remove it later, run: sudo cloudysave-uninstall"
fi
