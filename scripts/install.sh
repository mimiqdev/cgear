#!/bin/sh
set -eu

# C-Gear Server installer for Linux (x86_64/aarch64) and macOS (Apple Silicon / arm64).
#
# Usage:
#   curl -fsSL https://github.com/mimiqdev/cgear/releases/latest/download/install.sh | sh
#   curl -fsSL https://github.com/mimiqdev/cgear/releases/latest/download/install.sh | sh -s -- --systemd

REPO="${CGEAR_REPO:-mimiqdev/cgear}"
VERSION="${CGEAR_VERSION:-latest}"
BIN_DIR="${CGEAR_BIN_DIR:-$HOME/.local/bin}"
DATA_DIR="${CGEAR_DATA_DIR:-$HOME/.local/share/cgear}"
BASE_URL_OVERRIDE="${CGEAR_RELEASE_BASE_URL:-}"
INSTALL_SYSTEMD=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install the C-Gear server binary and bundled Web UI from GitHub Releases.

Options:
  --version <tag>    Release tag to install (e.g. v0.1.0, 0.1.0, or latest)
                     [env: CGEAR_VERSION, default: latest]
  --bin-dir <dir>    Directory for the cgear executable
                     [env: CGEAR_BIN_DIR, default: ~/.local/bin]
  --data-dir <dir>   Directory for server data and bundled Web UI (<dir>/web)
                     [env: CGEAR_DATA_DIR, default: ~/.local/share/cgear]
  --systemd          Write, enable, and restart ~/.config/systemd/user/cgear.service (Linux only)
  --no-systemd       Do not configure a systemd user service (default)
  -h, --help         Show this help message

Environment overrides:
  CGEAR_REPO              GitHub repository slug (default: mimiqdev/cgear)
  CGEAR_VERSION           Release tag or "latest"
  CGEAR_BIN_DIR           Executable install directory
  CGEAR_DATA_DIR          Data directory (Web UI installs into <dir>/web)
  CGEAR_RELEASE_BASE_URL  Custom base URL serving SHA256SUMS and release tarballs
                          (supports http(s):// and file:// for testing/mirrors)
EOF
}

info() {
  printf '[cgear-install] %s\n' "$1"
}

die() {
  printf '[cgear-install] error: %s\n' "$1" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "missing value for --version"
      VERSION="$2"
      shift 2
      ;;
    --bin-dir)
      [ $# -ge 2 ] || die "missing value for --bin-dir"
      BIN_DIR="$2"
      shift 2
      ;;
    --data-dir)
      [ $# -ge 2 ] || die "missing value for --data-dir"
      DATA_DIR="$2"
      shift 2
      ;;
    --systemd)
      INSTALL_SYSTEMD=1
      shift
      ;;
    --no-systemd)
      INSTALL_SYSTEMD=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (try --help)"
      ;;
  esac
done

command -v curl >/dev/null 2>&1 || die "curl is required"
command -v tar >/dev/null 2>&1 || die "tar is required"
command -v uname >/dev/null 2>&1 || die "uname is required"
command -v awk >/dev/null 2>&1 || die "awk is required"

# Detect OS and architecture.
RAW_OS="$(uname -s)"
RAW_ARCH="$(uname -m)"

case "$RAW_OS" in
  Linux)
    OS="linux"
    ;;
  Darwin)
    OS="macos"
    ;;
  *)
    die "unsupported operating system: $RAW_OS (expected Linux or Darwin)"
    ;;
esac

case "$RAW_ARCH" in
  x86_64|amd64)
    ARCH="x86_64"
    ;;
  aarch64|arm64)
    ARCH="aarch64"
    ;;
  *)
    die "unsupported CPU architecture: $RAW_ARCH (expected x86_64/amd64 or aarch64/arm64)"
    ;;
esac

if [ "$OS" = "macos" ]; then
  if [ "$ARCH" != "aarch64" ]; then
    die "unsupported macOS architecture: $RAW_ARCH (Intel macOS / x86_64 is not supported; Apple Silicon / arm64 is required)"
  fi
  TARGET="macos-aarch64"
else
  TARGET="linux-${ARCH}"
fi

NL='
'
validate_systemd_path() {
  label="$1"
  val="$2"
  case "$val" in
    *"$NL"*|*\"*|*%*)
      die "${label} cannot contain newlines, '\"', or '%' when --systemd is enabled: ${val}"
      ;;
  esac
}

if [ "$INSTALL_SYSTEMD" -eq 1 ]; then
  if [ "$OS" != "linux" ]; then
    die "--systemd is only supported on Linux"
  fi
  validate_systemd_path "--bin-dir" "$BIN_DIR"
  validate_systemd_path "--data-dir" "$DATA_DIR"
fi

# Determine SHA256 verification command (fail closed if unavailable).
if command -v sha256sum >/dev/null 2>&1; then
  SHA_CMD="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA_CMD="shasum -a 256"
else
  die "sha256sum or shasum is required for checksum verification"
fi

compute_sha256() {
  if [ "$SHA_CMD" = "sha256sum" ]; then
    sha256sum "$1" | awk '{print tolower($1)}'
  else
    shasum -a 256 "$1" | awk '{print tolower($1)}'
  fi
}

# Resolve release base URL.
VERSION_TAG="$VERSION"
VERSION_PLAIN=""
if [ "$VERSION" != "latest" ]; then
  case "$VERSION" in
    v*)
      VERSION_TAG="$VERSION"
      VERSION_PLAIN="${VERSION#v}"
      ;;
    *)
      VERSION_TAG="v${VERSION}"
      VERSION_PLAIN="$VERSION"
      ;;
  esac
fi

if [ -n "$BASE_URL_OVERRIDE" ]; then
  BASE_URL="${BASE_URL_OVERRIDE%/}"
elif [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION_TAG}"
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cgear-install.XXXXXX")"
WEB_TMP=""
WEB_OLD=""
BIN_TMP=""
BIN_OLD=""

cleanup() {
  rm -rf "$TMP_DIR"
  if [ -n "$BIN_TMP" ] && [ -e "$BIN_TMP" ]; then
    rm -f "$BIN_TMP"
  fi
  if [ -n "$BIN_OLD" ] && [ -e "$BIN_OLD" ]; then
    rm -f "$BIN_OLD"
  fi
  if [ -n "$WEB_TMP" ] && [ -e "$WEB_TMP" ]; then
    rm -rf "$WEB_TMP"
  fi
  if [ -n "$WEB_OLD" ] && [ -e "$WEB_OLD" ]; then
    rm -rf "$WEB_OLD"
  fi
}
trap cleanup EXIT INT TERM

CHECKSUMS_FILE="${TMP_DIR}/SHA256SUMS"
info "Downloading SHA256SUMS from ${BASE_URL}/SHA256SUMS"
curl -fsSL "${BASE_URL}/SHA256SUMS" -o "$CHECKSUMS_FILE" || die "failed to download ${BASE_URL}/SHA256SUMS"

# Select the target archive strictly from SHA256SUMS (works for latest without API calls).
EXPECTED_LINE=""
if [ -n "$VERSION_PLAIN" ]; then
  WANT_NAME="cgear-${VERSION_PLAIN}-${TARGET}.tar.gz"
  EXPECTED_LINE="$(awk -v name="$WANT_NAME" '
    NF >= 2 {
      file = $2
      sub(/^\*/, "", file)
      sub(/^\.\//, "", file)
      if (file == name) {
        print tolower($1) " " file
        exit
      }
    }
  ' "$CHECKSUMS_FILE")"
else
  EXPECTED_LINE="$(awk -v target="$TARGET" '
    NF >= 2 {
      file = $2
      sub(/^\*/, "", file)
      sub(/^\.\//, "", file)
      if (index(file, "cgear-") == 1 && file ~ ("-" target "\\.tar\\.gz$")) {
        print tolower($1) " " file
        exit
      }
    }
  ' "$CHECKSUMS_FILE")"
fi

[ -n "$EXPECTED_LINE" ] || die "no release archive for target '${TARGET}' (version: ${VERSION}) found in SHA256SUMS"

EXPECTED_SHA="$(printf '%s\n' "$EXPECTED_LINE" | awk '{print $1}')"
ARCHIVE_NAME="$(printf '%s\n' "$EXPECTED_LINE" | awk '{print $2}')"

case "$ARCHIVE_NAME" in
  */*|*..*|*\\*)
    die "refusing suspicious archive name from SHA256SUMS: ${ARCHIVE_NAME}"
    ;;
esac

case "$EXPECTED_SHA" in
  [0-9a-f][0-9a-f]*)
    if [ "${#EXPECTED_SHA}" -ne 64 ]; then
      die "invalid SHA256 length in SHA256SUMS for ${ARCHIVE_NAME}"
    fi
    ;;
  *)
    die "invalid SHA256 value in SHA256SUMS for ${ARCHIVE_NAME}"
    ;;
esac

ARCHIVE_PATH="${TMP_DIR}/${ARCHIVE_NAME}"
info "Downloading ${ARCHIVE_NAME}..."
curl -fsSL "${BASE_URL}/${ARCHIVE_NAME}" -o "$ARCHIVE_PATH" || die "failed to download ${BASE_URL}/${ARCHIVE_NAME}"

ACTUAL_SHA="$(compute_sha256 "$ARCHIVE_PATH")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  die "SHA256 mismatch for ${ARCHIVE_NAME}: expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}"
fi
info "Verified SHA256 (${EXPECTED_SHA})"

EXTRACT_DIR="${TMP_DIR}/extract"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR" || die "failed to extract ${ARCHIVE_NAME}"

SRC_BIN=""
SRC_WEB=""
if [ -f "${EXTRACT_DIR}/cgear" ]; then
  SRC_BIN="${EXTRACT_DIR}/cgear"
  if [ -d "${EXTRACT_DIR}/web" ]; then
    SRC_WEB="${EXTRACT_DIR}/web"
  fi
else
  for entry in "$EXTRACT_DIR"/*; do
    if [ -d "$entry" ] && [ -f "${entry}/cgear" ]; then
      SRC_BIN="${entry}/cgear"
      if [ -d "${entry}/web" ]; then
        SRC_WEB="${entry}/web"
      fi
      break
    fi
  done
fi

[ -n "$SRC_BIN" ] || die "extracted archive ${ARCHIVE_NAME} does not contain a 'cgear' binary"

if [ -n "$SRC_WEB" ] && [ ! -f "${SRC_WEB}/index.html" ]; then
  die "extracted archive ${ARCHIVE_NAME} contains 'web/' without index.html"
fi

mkdir -p "$BIN_DIR"
mkdir -p "$DATA_DIR"

# Stage both binary and Web UI before committing either swap so copy or
# disk-full errors leave the existing binary and Web UI untouched.
BIN_DEST="${BIN_DIR}/cgear"
BIN_TMP="${BIN_DIR}/.cgear.tmp.$$"
rm -f "$BIN_TMP"
cp "$SRC_BIN" "$BIN_TMP"
chmod 0755 "$BIN_TMP"

WEB_DEST="${DATA_DIR}/web"
if [ -n "$SRC_WEB" ]; then
  WEB_TMP="${DATA_DIR}/.web.tmp.$$"
  rm -rf "$WEB_TMP"
  cp -R "$SRC_WEB" "$WEB_TMP"
fi

# Commit binary swap (retaining a backup for rollback if the Web UI swap fails).
BIN_WAS_PRESENT=0
if [ -e "$BIN_DEST" ] && [ -n "$SRC_WEB" ]; then
  BIN_WAS_PRESENT=1
  BIN_OLD="${BIN_DIR}/.cgear.old.$$"
  rm -f "$BIN_OLD"
  ln "$BIN_DEST" "$BIN_OLD" 2>/dev/null || cp -p "$BIN_DEST" "$BIN_OLD" || die "failed to back up existing binary at ${BIN_DEST}"
fi
mv -f "$BIN_TMP" "$BIN_DEST" || die "failed to move new binary into ${BIN_DEST}"
BIN_TMP=""

# Commit Web UI swap (rolling back the binary swap if it fails).
if [ -n "$SRC_WEB" ]; then
  if [ -d "$WEB_DEST" ]; then
    WEB_OLD="${DATA_DIR}/.web.old.$$"
    rm -rf "$WEB_OLD"
    if ! mv "$WEB_DEST" "$WEB_OLD"; then
      if [ "$BIN_WAS_PRESENT" -eq 1 ] && [ -n "$BIN_OLD" ] && [ -e "$BIN_OLD" ]; then
        mv -f "$BIN_OLD" "$BIN_DEST" || true
        BIN_OLD=""
      else
        rm -f "$BIN_DEST" || true
      fi
      die "failed to move existing Web UI aside at ${WEB_DEST}"
    fi
    if ! mv "$WEB_TMP" "$WEB_DEST"; then
      mv "$WEB_OLD" "$WEB_DEST" || true
      WEB_OLD=""
      if [ "$BIN_WAS_PRESENT" -eq 1 ] && [ -n "$BIN_OLD" ] && [ -e "$BIN_OLD" ]; then
        mv -f "$BIN_OLD" "$BIN_DEST" || true
        BIN_OLD=""
      else
        rm -f "$BIN_DEST" || true
      fi
      die "failed to move new Web UI into ${WEB_DEST}"
    fi
    rm -rf "$WEB_OLD"
    WEB_OLD=""
  else
    if ! mv "$WEB_TMP" "$WEB_DEST"; then
      if [ "$BIN_WAS_PRESENT" -eq 1 ] && [ -n "$BIN_OLD" ] && [ -e "$BIN_OLD" ]; then
        mv -f "$BIN_OLD" "$BIN_DEST" || true
        BIN_OLD=""
      else
        rm -f "$BIN_DEST" || true
      fi
      die "failed to move new Web UI into ${WEB_DEST}"
    fi
  fi
  WEB_TMP=""
fi

if [ -n "$BIN_OLD" ] && [ -e "$BIN_OLD" ]; then
  rm -f "$BIN_OLD"
  BIN_OLD=""
fi

info "Installed binary to ${BIN_DEST}"
if [ -n "$SRC_WEB" ]; then
  info "Installed Web UI to ${WEB_DEST}"
else
  info "Archive did not include web/; server will run in API-only mode unless --web-dir is passed"
fi

if [ "$INSTALL_SYSTEMD" -eq 1 ]; then
  UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  UNIT_PATH="${UNIT_DIR}/cgear.service"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_PATH" <<EOF
[Unit]
Description=C-Gear Direct-IP Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart="${BIN_DEST}" --data-dir "${DATA_DIR}" serve --host 0.0.0.0 --port 7319
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
  info "Wrote systemd user unit to ${UNIT_PATH}"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload || die "systemctl --user daemon-reload failed"
    systemctl --user enable cgear.service || die "systemctl --user enable cgear.service failed"
    systemctl --user restart cgear.service || die "systemctl --user restart cgear.service failed"
    info "Enabled and restarted cgear.service"
  else
    info "systemctl not found; start the service manually after installing systemd"
  fi
fi

printf '\n'
info "Installation complete (${ARCHIVE_NAME})."

case ":${PATH:-}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    printf '\nNote: %s is not in your PATH. Add it to your shell profile:\n' "$BIN_DIR"
    printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
    ;;
esac

printf '\nNext steps:\n'
if [ "$INSTALL_SYSTEMD" -eq 1 ]; then
  printf '  systemctl --user status cgear.service\n'
  printf '  %s --data-dir %s doctor\n' "$BIN_DEST" "$DATA_DIR"
  printf '  %s --data-dir %s invite --max-permission full-access\n' "$BIN_DEST" "$DATA_DIR"
else
  printf '  %s --data-dir %s doctor\n' "$BIN_DEST" "$DATA_DIR"
  printf '  %s --data-dir %s serve --host 0.0.0.0 --port 7319\n' "$BIN_DEST" "$DATA_DIR"
fi
