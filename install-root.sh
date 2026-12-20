#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "This installer must be run from a root shell." >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
  echo "curl or wget is required to download CloudySave from GitHub." >&2
  exit 1
fi

SOURCE_REF="${CLOUDYSAVE_REF:-main}"
if [[ ! "${SOURCE_REF}" =~ ^[A-Za-z0-9._/-]+$ || "${SOURCE_REF}" == *..* || "${SOURCE_REF}" == /* || "${SOURCE_REF}" == */ ]]; then
  echo "CLOUDYSAVE_REF must be a branch or tag name (for example: main)." >&2
  exit 1
fi

case "${SOURCE_REF}" in
  refs/heads/*) SOURCE_REF="${SOURCE_REF#refs/heads/}" ;;
  refs/tags/*) SOURCE_REF="${SOURCE_REF#refs/tags/}" ;;
  refs/*)
    echo "Use a branch or tag ref for CLOUDYSAVE_REF." >&2
    exit 1
    ;;
esac

INSTALLER_TMP="$(mktemp "${TMPDIR:-/tmp}/cloudysave-root-install.XXXXXX")"
trap 'rm -f -- "$INSTALLER_TMP"' EXIT
INSTALLER_URL="https://raw.githubusercontent.com/riansio/CloudySave/${SOURCE_REF}/install.sh"

if command -v curl >/dev/null 2>&1; then
  curl --fail --location --silent --show-error --retry 3 "${INSTALLER_URL}" --output "${INSTALLER_TMP}"
else
  wget --quiet --tries=3 "${INSTALLER_URL}" --output-document="${INSTALLER_TMP}"
fi

CLOUDYSAVE_REF="${SOURCE_REF}" bash "${INSTALLER_TMP}"
