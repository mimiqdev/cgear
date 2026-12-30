#!/bin/sh
set -eu

# Package a macOS .app bundle into a compressed UDZO .dmg with an /Applications
# symlink, optionally injecting the compiled cgear server sidecar at NSH's
# asset:/bin/cgear location (Contents/Resources/nsh/assets/bin/cgear).

APP_PATH=""
OUT_PATH=""
ARCHIVE_PATH=""
SIDECAR_PATH=""
SIGN_IDENTITY=""
VOLUME_NAME="C-Gear"

usage() {
  cat <<'EOF'
Usage: package-macos-dmg.sh --app <path/to/c-gear.app> --out <path/to/C-Gear.dmg> [options]

Options:
  --app <path>          Path to the packaged macOS .app bundle (required)
  --out <path>          Output .dmg file path (required)
  --archive <path>      Optional output .tar.gz update archive built from the same
                        staged, sidecar-injected, signed .app bundle
  --sidecar <path>      Optional compiled cgear binary to copy to
                        <app>/Contents/Resources/nsh/assets/bin/cgear
  --sign <identity>     Optional macOS codesign identity (or "-" for ad-hoc)
                        used to sign the injected sidecar and outer .app bundle
  --volume-name <name>  DMG volume name (default: C-Gear)
  -h, --help            Show this help message
EOF
}

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --app)
      [ $# -ge 2 ] || die "missing value for --app"
      APP_PATH="$2"
      shift 2
      ;;
    --out)
      [ $# -ge 2 ] || die "missing value for --out"
      OUT_PATH="$2"
      shift 2
      ;;
    --archive)
      [ $# -ge 2 ] || die "missing value for --archive"
      ARCHIVE_PATH="$2"
      shift 2
      ;;
    --sidecar)
      [ $# -ge 2 ] || die "missing value for --sidecar"
      SIDECAR_PATH="$2"
      shift 2
      ;;
    --sign)
      [ $# -ge 2 ] || die "missing value for --sign"
      SIGN_IDENTITY="$2"
      shift 2
      ;;
    --volume-name)
      [ $# -ge 2 ] || die "missing value for --volume-name"
      VOLUME_NAME="$2"
      shift 2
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

[ -n "$APP_PATH" ] || die "--app is required"
[ -n "$OUT_PATH" ] || die "--out is required"
[ -d "$APP_PATH" ] || die "app bundle directory not found: $APP_PATH"

case "$APP_PATH" in
  *.app|*.app/) ;;
  *) die "--app path must end with .app: $APP_PATH" ;;
esac

if [ -n "$SIDECAR_PATH" ] && [ ! -f "$SIDECAR_PATH" ]; then
  die "sidecar binary not found: $SIDECAR_PATH"
fi

if ! command -v hdiutil >/dev/null 2>&1; then
  die "hdiutil is required (run on macOS to build .dmg images)"
fi

APP_PATH="${APP_PATH%/}"
APP_NAME="$(basename "$APP_PATH")"
OUT_DIR="$(dirname "$OUT_PATH")"
mkdir -p "$OUT_DIR"

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/cgear-dmg.XXXXXX")"
ARCHIVE_TMP=""
cleanup() {
  rm -rf "$STAGE_DIR"
  if [ -n "$ARCHIVE_TMP" ] && [ -e "$ARCHIVE_TMP" ]; then
    rm -f "$ARCHIVE_TMP"
  fi
}
trap cleanup EXIT INT TERM

STAGE_APP="${STAGE_DIR}/${APP_NAME}"
if command -v ditto >/dev/null 2>&1; then
  ditto "$APP_PATH" "$STAGE_APP"
else
  cp -a "$APP_PATH" "$STAGE_APP"
fi

if [ -n "$SIDECAR_PATH" ]; then
  SIDECAR_DEST_DIR="${STAGE_APP}/Contents/Resources/nsh/assets/bin"
  SIDECAR_DEST="${SIDECAR_DEST_DIR}/cgear"
  mkdir -p "$SIDECAR_DEST_DIR"
  cp "$SIDECAR_PATH" "$SIDECAR_DEST"
  chmod 0755 "$SIDECAR_DEST"
  printf '[package-macos-dmg] Bundled sidecar at %s\n' "Contents/Resources/nsh/assets/bin/cgear"

  if [ -n "$SIGN_IDENTITY" ]; then
    command -v codesign >/dev/null 2>&1 || die "codesign is required when --sign is specified"
    if [ "$SIGN_IDENTITY" = "-" ]; then
      codesign --force --sign - "$SIDECAR_DEST"
      codesign --force --preserve-metadata=entitlements --sign - "$STAGE_APP"
    else
      codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$SIDECAR_DEST"
      codesign --force --options runtime --timestamp --preserve-metadata=entitlements --sign "$SIGN_IDENTITY" "$STAGE_APP"
    fi
    codesign --verify --strict "$SIDECAR_DEST" "$STAGE_APP"
    printf '[package-macos-dmg] Signed sidecar and app bundle with identity: %s\n' "$SIGN_IDENTITY"
  else
    printf 'warning: --sidecar injected without --sign; any existing bundle signature may be invalidated\n' >&2
  fi
fi

if [ -n "$ARCHIVE_PATH" ]; then
  command -v tar >/dev/null 2>&1 || die "tar is required when --archive is specified"
  ARCHIVE_DIR="$(dirname "$ARCHIVE_PATH")"
  mkdir -p "$ARCHIVE_DIR"
  ARCHIVE_TMP="${ARCHIVE_PATH}.tmp.$$"
  rm -f "$ARCHIVE_TMP"
  COPYFILE_DISABLE=1 tar -C "$STAGE_DIR" -czf "$ARCHIVE_TMP" "$APP_NAME"
  mv -f "$ARCHIVE_TMP" "$ARCHIVE_PATH"
  ARCHIVE_TMP=""
  printf '[package-macos-dmg] Created update archive %s\n' "$ARCHIVE_PATH"
fi

ln -s /Applications "${STAGE_DIR}/Applications"

# Remove any existing output file cleanly before creating the UDZO image.
rm -f "$OUT_PATH"
hdiutil create \
  -volname "$VOLUME_NAME" \
  -srcfolder "$STAGE_DIR" \
  -ov \
  -format UDZO \
  "$OUT_PATH"

printf '[package-macos-dmg] Created %s\n' "$OUT_PATH"
