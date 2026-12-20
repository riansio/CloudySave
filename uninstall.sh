#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/cloudysave"
DATA_DIR="/var/lib/cloudysave"
CONFIG_DIR="/etc/cloudysave"
SERVICE_FILE="/etc/systemd/system/cloudysave.service"
LAUNCHER="/usr/local/bin/cloudysave"
UNINSTALLER="/usr/local/bin/cloudysave-uninstall"
KEEP_DATA=false

usage() {
  echo "Usage: sudo $0 [--keep-data]"
  echo "  --keep-data  Remove the app but preserve accounts, files, config, and service user."
}

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this uninstaller as root: sudo $0" >&2
  exit 1
fi

if [[ "$#" -gt 1 ]]; then
  usage >&2
  exit 2
fi
if [[ "$#" -eq 1 ]]; then
  if [[ "$1" != "--keep-data" ]]; then
    usage >&2
    exit 2
  fi
  KEEP_DATA=true
fi

if [[ "${KEEP_DATA}" == true ]]; then
  read -r -p "Remove CloudySave but keep its data? Type YES to continue: " confirmation
  if [[ "${confirmation}" != "YES" ]]; then
    echo "Uninstall cancelled."
    exit 1
  fi
else
  echo "This will permanently delete CloudySave and all stored files and accounts."
  read -r -p "Type PURGE to continue: " confirmation
  if [[ "${confirmation}" != "PURGE" ]]; then
    echo "Uninstall cancelled."
    exit 1
  fi
fi

if [[ -f "${SERVICE_FILE}" ]]; then
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet cloudysave.service; then
      systemctl stop cloudysave.service
    fi
    if systemctl is-enabled --quiet cloudysave.service; then
      systemctl disable cloudysave.service
    fi
  fi
  rm -- "${SERVICE_FILE}"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload
  fi
fi

rm -f -- "${LAUNCHER}"
rm -f -- "${UNINSTALLER}"
rm -rf -- "${APP_DIR}"

if [[ "${KEEP_DATA}" == false ]]; then
  rm -rf -- "${DATA_DIR}" "${CONFIG_DIR}"
  if id cloudysave >/dev/null 2>&1; then
    userdel cloudysave
  fi
  echo "CloudySave and its data have been removed."
else
  echo "CloudySave app files have been removed. Data, config, and the cloudysave account were preserved."
fi
