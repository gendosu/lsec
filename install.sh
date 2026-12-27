#!/bin/sh
# Installer for the lsec CLI (https://github.com/gendosu/lsec).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/gendosu/lsec/main/install.sh | sh
#
# Environment variables:
#   LSEC_INSTALL_DIR  install destination directory (default: ~/.local/bin)
#   LSEC_NO_MODIFY_PATH  set to 1 to leave shell profiles untouched
#   LSEC_VERSION      release tag to install, e.g. v0.3.0 (default: latest)
set -eu

REPO="gendosu/lsec"
INSTALL_DIR="${LSEC_INSTALL_DIR:-"$HOME/.local/bin"}"
VERSION="${LSEC_VERSION:-latest}"

case "$(uname -s)" in
  Darwin) os="darwin" ;;
  Linux) os="linux" ;;
  *)
    echo "lsec: unsupported OS: $(uname -s) (supported: macOS, Linux)" >&2
    exit 1
    ;;
esac

case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *)
    echo "lsec: unsupported CPU architecture: $(uname -m) (supported: arm64, x86_64)" >&2
    exit 1
    ;;
esac

asset="lsec-${os}-${arch}"

if [ "$VERSION" = "latest" ]; then
  base_url="https://github.com/${REPO}/releases/latest/download"
else
  base_url="https://github.com/${REPO}/releases/download/${VERSION}"
fi

tmpdir=""
placing=false
cleanup() {
  trap '' INT TERM
  if [ -n "$tmpdir" ]; then
    rm -rf "$tmpdir"
  fi
}
interrupt() {
  trap '' INT TERM
  if [ "$placing" = true ] && [ -n "${!:-}" ]; then
    kill -TERM "$!" 2>/dev/null || :
    wait "$!" 2>/dev/null || :
  fi
  exit "$1"
}
trap cleanup EXIT
trap 'interrupt 130' INT
trap 'interrupt 143' TERM

# Stage on the destination filesystem, which may differ from or allow execution unlike TMPDIR.
mkdir -p "$INSTALL_DIR"
tmpdir="$(mktemp -d "${INSTALL_DIR}/.lsec-install.XXXXXX")"

echo "Downloading ${asset} (${VERSION}) ..."
curl -fsSL -o "${tmpdir}/lsec" "${base_url}/${asset}"
curl -fsSL -o "${tmpdir}/SHA256SUMS" "${base_url}/SHA256SUMS"

expected="$(awk -v name="$asset" '$2 == name { print $1 }' "${tmpdir}/SHA256SUMS")"
if [ -z "$expected" ]; then
  echo "lsec: no checksum entry for ${asset} in SHA256SUMS" >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "${tmpdir}/lsec")"
else
  actual="$(shasum -a 256 "${tmpdir}/lsec")"
fi
actual="${actual%% *}"
if [ "$expected" != "$actual" ]; then
  echo "lsec: SHA256 checksum mismatch for ${asset}" >&2
  echo "  expected: ${expected}" >&2
  echo "  actual:   ${actual}" >&2
  exit 1
fi

chmod +x "${tmpdir}/lsec"

# Validate before replacing the working installation.
"${tmpdir}/lsec" --version > /dev/null

if [ -d "${INSTALL_DIR}/lsec" ]; then
  echo "lsec: install target is a directory: ${INSTALL_DIR}/lsec" >&2
  exit 1
fi
# Use the final basename and its parent so mv cannot descend into an existing lsec/.
# An interruptible wait lets the signal handler stop and reap mv before cleanup.
placing=true
mv -f "${tmpdir}/lsec" "${INSTALL_DIR}/" &
wait "$!"
placing=false

echo "Installed: ${INSTALL_DIR}/lsec"

quote_path() {
  LSEC_PATH="$1" awk 'BEGIN {
    q = sprintf("%c", 39)
    n = split(ENVIRON["LSEC_PATH"], parts, q)
    printf "%s%s", q, parts[1]
    for (i = 2; i <= n; i++) printf "%s%s", q "\\" q q, parts[i]
    print q
  }'
}

manual_setup() {
  case ":${PATH}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
      printf '\nNOTE: %s is not on your PATH.\n' "$INSTALL_DIR"
      printf '  export PATH=%s${PATH:+:"$PATH"}\n' "$(quote_path "$INSTALL_DIR")"
      ;;
  esac
  echo 'Run lsec shim init and add the printed PATH setting to your shell profile.'
}

write_block() {
  echo '# >>> lsec initialize >>>'
  printf 'if [ -x %s/lsec ]; then\n' "$quoted"
  printf '  case ":${PATH-}:" in\n    *:%s:*) ;;\n    *) export PATH=%s${PATH:+:"$PATH"} ;;\n  esac\n' "$quoted" "$quoted"
  if [ "$manual" = no ]; then
    # Evaluate only the installed binary's output, with an empty PATH to isolate the shim directory.
    printf '  if _lsec_shims=$(\n    unset BUN_BE_BUN BUN_OPTIONS\n    init=$(%s/lsec shim init 2>/dev/null) || exit 1\n' "$quoted"
    cat <<'BLOCK'
    PATH=''
    eval "$init" && printf '%s' "$PATH"
  ) && [ -n "$_lsec_shims" ]; then
    case ":${PATH-}:" in
      *:"$_lsec_shims":*) ;;
      *) export PATH="$_lsec_shims${PATH:+:$PATH}" ;;
    esac
  fi
  unset _lsec_shims
BLOCK
  fi
  echo 'fi'
  echo '# <<< lsec initialize <<<'
}

configure_shell() {
  [ "${LSEC_NO_MODIFY_PATH:-}" != 1 ] || return 1
  parent=$(ps -p "$PPID" -o comm= 2>/dev/null || :)
  parent=${parent##*/}
  case "${parent#-}" in
    bash|zsh) shell=${parent#-} ;;
    fish|tcsh|csh|ksh|dash|nu) return 1 ;;
    *) shell=${SHELL:-} ;;
  esac
  case "${shell##*/}" in
    zsh) rc="${ZDOTDIR:-$HOME}/.zshrc" ;;
    bash) rc="$HOME/.bashrc" ;;
    *) return 1 ;;
  esac

  case "$INSTALL_DIR" in
    /*) ;;
    *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;;
  esac
  case "$INSTALL_DIR" in
    *:*|*'
'*|*"$(printf '\r')"*) return 1 ;;
  esac
  manual=no
  if [ -e "$rc" ] || [ -L "$rc" ]; then
    [ -f "$rc" ] && [ -r "$rc" ] || return 1
    manual=$(awk '
      /^# >>> lsec initialize >>>$/ { start++ }
      /^# <<< lsec initialize <<<$/ { stop++ }
      /^[[:space:]]*eval .*lsec[[:space:]]+shim[[:space:]]+init/ ||
      /^[[:space:]]*export PATH=.*\/lsec\/shims/ { manual=1 }
      END {
        if (start || stop) print (start == 1 && stop == 1 ? "installed" : "invalid")
        else print (manual ? "yes" : "no")
      }
    ' "$rc") || return 1
  fi
  case "$manual" in
    invalid) return 1 ;;
    installed) printf 'Already configured: %s\n' "$rc" ;;
    *)
      quoted=$(quote_path "$INSTALL_DIR") || return 1
      block=$(write_block) || return 1
      printf '\n%s\n' "$block" >> "$rc" || return 1
      printf 'Updated: %s\n' "$rc"
      ;;
  esac
  printf 'Restart your shell or run: source %s\n' "$(quote_path "$rc")"
  if [ "${shell##*/}" = bash ]; then
    echo 'For login Bash, make sure your login profile sources ~/.bashrc.'
  fi
}

configure_shell || manual_setup
