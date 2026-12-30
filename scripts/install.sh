#!/bin/sh
set -eu

AATA_VERSION="${AATA_VERSION:-latest}"
AATA_INSTALL_DIR="${AATA_INSTALL_DIR:-${HOME}/.local/bin}"
AATA_REPO="${AATA_REPO:-m1keeel/any-agent-to-alexa}"

fail() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin)
    case "$ARCH" in
      arm64|aarch64) TARGET="darwin-arm64" ;;
      *)
        fail "Unsupported macOS architecture: ${ARCH}. Prebuilt binaries support Apple Silicon (arm64) only; use 'npx aata-agents' (Node.js >= 22.13) or build locally with 'pnpm build:binary'."
        ;;
    esac
    ;;
  Linux)
    case "$ARCH" in
      x86_64|amd64) TARGET="linux-x64" ;;
      arm64|aarch64) TARGET="linux-arm64" ;;
      *)
        fail "Unsupported Linux architecture: ${ARCH}. Prebuilt binaries support x64 and arm64; use 'npx aata-agents' (Node.js >= 22.13) or build locally with 'pnpm build:binary'."
        ;;
    esac
    ;;
  *)
    fail "Unsupported operating system: ${OS}. Prebuilt binaries support macOS (Apple Silicon) and Linux (x64 / arm64); use 'npx aata-agents' (Node.js >= 22.13) or build locally with 'pnpm build:binary'."
    ;;
esac

ARCHIVE="aata-${TARGET}.tar.gz"

if [ "$AATA_VERSION" = "latest" ]; then
  DOWNLOAD_BASE="https://github.com/${AATA_REPO}/releases/latest/download"
else
  case "$AATA_VERSION" in
    v*) TAG="$AATA_VERSION" ;;
    *) TAG="v${AATA_VERSION}" ;;
  esac
  DOWNLOAD_BASE="https://github.com/${AATA_REPO}/releases/download/${TAG}"
fi

command -v curl >/dev/null 2>&1 || fail "curl is required to download AATA. Install curl and retry."

TMP_DIR="$(mktemp -d)"
STAGED_BINARY=""
cleanup() {
  rm -rf "$TMP_DIR"
  if [ -n "$STAGED_BINARY" ]; then
    rm -f "$STAGED_BINARY"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

curl -fsSL "${DOWNLOAD_BASE}/${ARCHIVE}" -o "${TMP_DIR}/${ARCHIVE}"
curl -fsSL "${DOWNLOAD_BASE}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"

EXPECTED="$(awk -v archive="${ARCHIVE}" '
  {
    digest = $1
    name = $2
    sub(/^\*/, "", name)
    sub(/^\.\//, "", name)
    if (name == archive) {
      print digest
      exit
    }
  }
' "${TMP_DIR}/SHA256SUMS.txt")"
[ -n "$EXPECTED" ] || fail "Could not find a SHA-256 checksum for ${ARCHIVE} in SHA256SUMS.txt."

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "${TMP_DIR}/${ARCHIVE}" | awk '{ print $1 }')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ARCHIVE}" | awk '{ print $1 }')"
else
  fail "Neither sha256sum nor shasum is available; cannot verify the SHA-256 checksum."
fi

EXPECTED="$(printf '%s' "$EXPECTED" | tr '[:upper:]' '[:lower:]')"
ACTUAL="$(printf '%s' "$ACTUAL" | tr '[:upper:]' '[:lower:]')"
[ "$ACTUAL" = "$EXPECTED" ] || fail "SHA-256 checksum mismatch for ${ARCHIVE} (expected ${EXPECTED}, got ${ACTUAL})."

tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "${TMP_DIR}"
[ -f "${TMP_DIR}/aata" ] || fail "Archive ${ARCHIVE} did not contain an aata binary."

mkdir -p "${AATA_INSTALL_DIR}"
STAGED_BINARY="$(mktemp "${AATA_INSTALL_DIR}/.aata.tmp.XXXXXX")"
cp "${TMP_DIR}/aata" "${STAGED_BINARY}"
chmod 0755 "${STAGED_BINARY}"
mv -f "${STAGED_BINARY}" "${AATA_INSTALL_DIR}/aata"
STAGED_BINARY=""

"${AATA_INSTALL_DIR}/aata" --version

case ":${PATH:-}:" in
  *":${AATA_INSTALL_DIR}:"*) ;;
  *)
    printf 'Add AATA to your PATH by appending this line to ~/.zshrc or ~/.bashrc:\n'
    printf 'export PATH="%s:$PATH"\n' "${AATA_INSTALL_DIR}"
    ;;
esac
