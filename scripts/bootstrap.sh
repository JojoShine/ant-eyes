#!/usr/bin/env bash
set -euo pipefail

# ant-eyes v4 zero-prerequisite bootstrap installer
# Supports --online (default, China mirrors + CentOS 7 glibc-217 check) and --offline <bundle-dir>.

NVM_VERSION="0.40.1"
NVM_CHINA_SOURCE="https://gitee.com/mirrors/nvm.git"
NVM_INSTALL_URL="https://gitee.com/mirrors/nvm/raw/v${NVM_VERSION}/install.sh"
NVM_ARCHIVE_URL="https://gitee.com/mirrors/nvm/repository/archive/v${NVM_VERSION}.tar.gz"
NVM_NODEJS_ORG_MIRROR_DEFAULT="https://npmmirror.com/mirrors/node"
UNOFFICIAL_GLIBC217_MIRROR="https://unofficial-builds.nodejs.org/download/release"
NPM_CHINA_REGISTRY="https://registry.npmmirror.com"
OFFLINE_REPO_TARGET="${ANT_EYES_OFFLINE_REPO_TARGET:-/opt/ant-eyes/offline-repo}"

MODE="online"
EXPLICIT_ONLINE=0
OFFLINE_DIR=""
NODE_VERSION="20"
DRY_RUN=0

usage() {
  cat <<'EOF'
ant-eyes v4 Bootstrap Installer (Zero Node.js prerequisite)

Usage:
  bootstrap.sh [options]

Options:
  --online                  Install nvm + Node.js LTS (>=18) + ant-eyes via China mirrors (default)
  --offline <bundle-dir>    Install offline from extracted ant-eyes-offline-<distro>-<arch> bundle
                            and register <bundle-dir>/offline-repo at /opt/ant-eyes/offline-repo
  --node-version <ver>      Target Node.js version to install when Node < 18 (default: 20)
  --dry-run                 Print planned steps and commands without modifying the system
  -h, --help                Show this help message and exit

Examples:
  bash scripts/bootstrap.sh
  bash scripts/bootstrap.sh --dry-run
  bash scripts/bootstrap.sh --node-version 20.18.1
  sudo bash scripts/bootstrap.sh --offline ./ant-eyes-offline-ubuntu22-x86_64
EOF
}

log_info() { printf '[INFO] %s\n' "$*"; }
log_ok() { printf '[OK]   %s\n' "$*"; }
log_warn() { printf '[WARN] %s\n' "$*" >&2; }
log_err() { printf '[ERR]  %s\n' "$*" >&2; }

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] %s\n' "$*"
    return 0
  fi
  "$@"
}

validate_node_version() {
  local ver="$1"
  if [[ ! "$ver" =~ ^(lts|lts/\*|v?[0-9]+(\.[0-9]+){0,2})$ ]]; then
    log_err "Invalid --node-version '${ver}': expected e.g. 20, 20.18.1, lts, or lts/*"
    exit 1
  fi
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --online)
        if [[ "$MODE" == "offline" ]]; then
          log_err "Cannot specify both --online and --offline"
          exit 1
        fi
        EXPLICIT_ONLINE=1
        MODE="online"
        shift
        ;;
      --offline)
        if [[ "$EXPLICIT_ONLINE" -eq 1 ]]; then
          log_err "Cannot specify both --online and --offline"
          exit 1
        fi
        if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == -* ]]; then
          log_err "--offline requires a <bundle-dir> argument"
          exit 1
        fi
        MODE="offline"
        OFFLINE_DIR="$2"
        shift 2
        ;;
      --offline=*)
        if [[ "$EXPLICIT_ONLINE" -eq 1 ]]; then
          log_err "Cannot specify both --online and --offline"
          exit 1
        fi
        OFFLINE_DIR="${1#*=}"
        if [[ -z "$OFFLINE_DIR" ]]; then
          log_err "--offline requires a non-empty <bundle-dir> argument"
          exit 1
        fi
        MODE="offline"
        shift
        ;;
      --node-version)
        if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == -* ]]; then
          log_err "--node-version requires a version value"
          exit 1
        fi
        NODE_VERSION="$2"
        shift 2
        ;;
      --node-version=*)
        NODE_VERSION="${1#*=}"
        if [[ -z "$NODE_VERSION" ]]; then
          log_err "--node-version requires a non-empty value"
          exit 1
        fi
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        log_err "Unknown option or argument: $1"
        usage >&2
        exit 1
        ;;
    esac
  done

  validate_node_version "$NODE_VERSION"
}

detect_arch() {
  local raw
  raw="$(uname -m)"
  case "$raw" in
    x86_64|amd64) printf 'x86_64' ;;
    aarch64|arm64) printf 'aarch64' ;;
    *) printf '%s' "$raw" ;;
  esac
}

to_node_arch() {
  case "$1" in
    x86_64) printf 'x64' ;;
    aarch64) printf 'arm64' ;;
    *) printf '%s' "$1" ;;
  esac
}

detect_glibc_version() {
  local line ver=""
  if command -v ldd >/dev/null 2>&1; then
    line="$(ldd --version 2>&1 | head -n 1 || true)"
    if printf '%s' "$line" | grep -qiE 'gnu libc|glibc'; then
      ver="$(printf '%s\n' "$line" | grep -oE '[0-9]+\.[0-9]+' | tail -n 1 || true)"
    fi
  fi
  if [[ -z "$ver" ]] && command -v getconf >/dev/null 2>&1; then
    line="$(getconf GNU_LIBC_VERSION 2>/dev/null || true)"
    if printf '%s' "$line" | grep -qi 'glibc'; then
      ver="$(printf '%s\n' "$line" | grep -oE '[0-9]+\.[0-9]+' | tail -n 1 || true)"
    fi
  fi
  printf '%s' "$ver"
}

is_glibc_lt_228() {
  local ver="$1"
  if [[ -z "$ver" || ! "$ver" =~ ^[0-9]+\.[0-9]+$ ]]; then
    return 1
  fi
  local maj min
  maj="${ver%%.*}"
  min="${ver#*.}"
  if (( 10#$maj < 2 || (10#$maj == 2 && 10#$min < 28) )); then
    return 0
  fi
  return 1
}

detect_pkg_manager() {
  if command -v apt-get >/dev/null 2>&1; then
    printf 'apt'
  elif command -v dnf >/dev/null 2>&1; then
    printf 'dnf'
  elif command -v yum >/dev/null 2>&1; then
    printf 'yum'
  elif [[ -f /etc/debian_version ]]; then
    printf 'apt'
  elif [[ -f /etc/redhat-release ]]; then
    printf 'yum'
  else
    printf 'none'
  fi
}

activate_nvm_in_parent_shell() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    return 0
  fi
  if [[ "${ANT_EYES_BOOTSTRAP_SKIP_SYSTEM_NODE_FALLBACK:-0}" == "1" ]]; then
    return 0
  fi
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    return 0
  fi
  if [[ -s "${NVM_DIR}/nvm.sh" ]]; then
    set +eu
    # shellcheck source=/dev/null
    . "${NVM_DIR}/nvm.sh" >/dev/null 2>&1 || true
    set -eu
  fi
}

detect_node_status() {
  local ver="" major=0
  if command -v node >/dev/null 2>&1; then
    ver="$(node -v 2>/dev/null || true)"
  elif [[ "${ANT_EYES_BOOTSTRAP_SKIP_SYSTEM_NODE_FALLBACK:-0}" != "1" && -s "${NVM_DIR}/nvm.sh" ]]; then
    # Try loading already-installed nvm in case caller hasn't sourced shell profile yet
    set +eu
    # shellcheck source=/dev/null
    . "${NVM_DIR}/nvm.sh" >/dev/null 2>&1 || true
    set -eu
    if command -v node >/dev/null 2>&1; then
      ver="$(node -v 2>/dev/null || true)"
    fi
  fi

  if [[ -n "$ver" ]]; then
    local stripped="${ver#v}"
    local maj_part="${stripped%%.*}"
    if [[ "$maj_part" =~ ^[0-9]+$ ]]; then
      major="$maj_part"
    fi
  fi
  printf '%s|%s' "$major" "$ver"
}

detect_profile_path() {
  local bashrc="${HOME}/.bashrc"
  local zshrc="${HOME}/.zshrc"
  if [[ "${SHELL:-}" == *zsh ]] || { [[ -f "$zshrc" ]] && [[ ! -f "$bashrc" ]]; }; then
    printf '%s' "$zshrc"
  else
    printf '%s' "$bashrc"
  fi
}

upsert_nvm_profile() {
  local profile_path nvm_dir_expr
  profile_path="$(detect_profile_path)"
  if [[ "${NVM_DIR}" == "${HOME}/"* ]]; then
    nvm_dir_expr="\$HOME/${NVM_DIR#"${HOME}/"}"
  else
    nvm_dir_expr="${NVM_DIR}"
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] Ensure nvm environment block (# >>> ant-eyes nvm >>>) in %s\n' "$profile_path"
    return 0
  fi

  if [[ -f "$profile_path" ]] && grep -q 'NVM_NODEJS_ORG_MIRROR' "$profile_path" && grep -q 'nvm.sh' "$profile_path"; then
    return 0
  fi

  if [[ -f "$profile_path" ]]; then
    cp -p "$profile_path" "${profile_path}.ant-eyes.bak.$(date +%Y%m%d%H%M%S)"
  fi

  mkdir -p "$(dirname "$profile_path")"
  cat >> "$profile_path" <<EOF

# >>> ant-eyes nvm >>>
export NVM_DIR="${nvm_dir_expr}"
export NVM_NODEJS_ORG_MIRROR="${NVM_NODEJS_ORG_MIRROR_DEFAULT}"
[ -s "\$NVM_DIR/nvm.sh" ] && \\. "\$NVM_DIR/nvm.sh"
# <<< ant-eyes nvm <<<
EOF
}

download_file() {
  local url="$1" dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    log_err "Neither curl nor wget is available to download ${url}"
    return 1
  fi
}

install_nvm_online() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  export NVM_SOURCE="${NVM_CHINA_SOURCE}"
  export NVM_NODEJS_ORG_MIRROR="${NVM_NODEJS_ORG_MIRROR_DEFAULT}"

  if [[ -s "${NVM_DIR}/nvm.sh" ]]; then
    log_ok "nvm already installed at ${NVM_DIR}"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] export NVM_DIR=%q NVM_SOURCE=%q NVM_NODEJS_ORG_MIRROR=%q\n' \
      "$NVM_DIR" "$NVM_SOURCE" "$NVM_NODEJS_ORG_MIRROR"
    printf '[DRY-RUN] Install nvm v%s into %s (git clone %s or curl %s)\n' \
      "$NVM_VERSION" "$NVM_DIR" "$NVM_SOURCE" "$NVM_INSTALL_URL"
    upsert_nvm_profile
    return 0
  fi

  log_info "Installing nvm v${NVM_VERSION} from ${NVM_SOURCE} ..."
  if command -v git >/dev/null 2>&1; then
    mkdir -p "$(dirname "$NVM_DIR")"
    if ! git clone --depth 1 --branch "v${NVM_VERSION}" "$NVM_SOURCE" "$NVM_DIR" 2>/dev/null; then
      rm -rf "$NVM_DIR"
      git clone --depth 1 "$NVM_SOURCE" "$NVM_DIR"
    fi
  else
    local tmp_dir archive_path
    tmp_dir="$(mktemp -d)"
    archive_path="${tmp_dir}/nvm.tar.gz"
    mkdir -p "$NVM_DIR"
    if download_file "$NVM_ARCHIVE_URL" "$archive_path"; then
      tar -xzf "$archive_path" -C "$NVM_DIR" --strip-components=1
    else
      local install_sh="${tmp_dir}/install.sh"
      download_file "$NVM_INSTALL_URL" "$install_sh"
      PROFILE=/dev/null bash "$install_sh"
    fi
    rm -rf "$tmp_dir"
  fi

  if [[ ! -s "${NVM_DIR}/nvm.sh" ]]; then
    log_err "Failed to install nvm into ${NVM_DIR}"
    return 1
  fi

  upsert_nvm_profile
  log_ok "nvm installed at ${NVM_DIR}"
}

resolve_glibc217_version() {
  local req="${1#v}"
  if [[ "$req" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf 'v%s' "$req"
    return 0
  fi
  local prefix="v${req}."
  if [[ "$req" == "lts" || "$req" == "lts/*" ]]; then
    prefix="v20."
  fi

  local tmp_index resolved=""
  tmp_index="$(mktemp)"
  if download_file "${UNOFFICIAL_GLIBC217_MIRROR}/index.tab" "$tmp_index" 2>/dev/null; then
    resolved="$(awk -F'\t' -v p="$prefix" 'NR>1 && index($1, p)==1 && $3 ~ /linux-x64-glibc-217/ { print $1; exit }' "$tmp_index" || true)"
  fi
  rm -f "$tmp_index"

  if [[ -n "$resolved" ]]; then
    printf '%s' "$resolved"
  else
    printf 'v20.18.1'
  fi
}

install_node_online_glibc217() {
  local arch="$1" glibc_ver="$2"
  log_warn "Detected glibc ${glibc_ver} (< 2.28, e.g. CentOS 7). Official Node.js >= 18 binaries require glibc >= 2.28."
  log_info "Guidance: Use unofficial glibc-217 compatible builds from ${UNOFFICIAL_GLIBC217_MIRROR}"

  if [[ "$arch" != "x86_64" ]]; then
    log_warn "Unofficial glibc-217 binaries at ${UNOFFICIAL_GLIBC217_MIRROR} only support x86_64 (detected: ${arch})."
    log_warn "Please upgrade OS glibc >= 2.28 or build Node.js >= 18 from source for ${arch}."
    if [[ "$DRY_RUN" -eq 1 ]]; then
      return 0
    fi
    return 1
  fi

  install_nvm_online

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] Resolve latest Node %s linux-x64-glibc-217 build from %s\n' \
      "$NODE_VERSION" "$UNOFFICIAL_GLIBC217_MIRROR"
    printf '[DRY-RUN] Extract node-v*-linux-x64-glibc-217.tar.gz into %s/versions/node/ and run nvm alias default\n' \
      "$NVM_DIR"
    return 0
  fi

  local full_ver tarball_name url tmp_dir tarball_path dest_dir
  full_ver="$(resolve_glibc217_version "$NODE_VERSION")"
  tarball_name="node-${full_ver}-linux-x64-glibc-217.tar.gz"
  url="${UNOFFICIAL_GLIBC217_MIRROR}/${full_ver}/${tarball_name}"
  tmp_dir="$(mktemp -d)"
  tarball_path="${tmp_dir}/${tarball_name}"
  dest_dir="${NVM_DIR}/versions/node/${full_ver}"

  log_info "Downloading ${url} ..."
  if ! download_file "$url" "$tarball_path"; then
    rm -rf "$tmp_dir"
    log_err "Failed to download ${url}. You can also build Node >= 18 from source or use an OS with glibc >= 2.28."
    return 1
  fi

  mkdir -p "$dest_dir"
  tar -xzf "$tarball_path" -C "$dest_dir" --strip-components=1
  rm -rf "$tmp_dir"

  set +eu
  # shellcheck source=/dev/null
  . "${NVM_DIR}/nvm.sh" || log_warn "nvm.sh returned non-zero status while loading (continuing)"
  if declare -F nvm >/dev/null 2>&1 || command -v nvm >/dev/null 2>&1; then
    nvm use "$full_ver" || log_warn "nvm use ${full_ver} returned non-zero status (activating PATH directly)"
    nvm alias default "$full_ver" || log_warn "nvm alias default ${full_ver} returned non-zero status"
  fi
  if [[ "$(node -v 2>/dev/null || true)" != "${full_ver}"* ]] && [[ -d "${dest_dir}/bin" ]]; then
    export PATH="${dest_dir}/bin:${PATH}"
  fi
  set -eu
  if ! command -v node >/dev/null 2>&1 || [[ "$(node -v 2>/dev/null || true)" != "${full_ver}"* ]]; then
    log_err "Failed to activate Node.js ${full_ver} from ${dest_dir}"
    return 1
  fi
  log_ok "Installed glibc-217 compatible Node.js ${full_ver} via unofficial builds"
}

install_node_online_standard() {
  local nvm_target="$NODE_VERSION"
  if [[ "$nvm_target" == "lts" ]]; then
    nvm_target="lts/*"
  fi

  install_nvm_online

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] source "%s/nvm.sh" && NVM_NODEJS_ORG_MIRROR="%s" nvm install "%s" && nvm alias default "%s"\n' \
      "$NVM_DIR" "$NVM_NODEJS_ORG_MIRROR_DEFAULT" "$nvm_target" "$nvm_target"
    return 0
  fi

  local nvm_install_rc=0 installed_ver="" installed_major=0 stripped="" maj=""
  set +eu
  # shellcheck source=/dev/null
  . "${NVM_DIR}/nvm.sh" || log_warn "nvm.sh returned non-zero status while loading (continuing)"
  export NVM_NODEJS_ORG_MIRROR="${NVM_NODEJS_ORG_MIRROR_DEFAULT}"
  if declare -F nvm >/dev/null 2>&1 || command -v nvm >/dev/null 2>&1; then
    nvm install "$nvm_target"
    nvm_install_rc=$?
    if command -v node >/dev/null 2>&1; then
      nvm alias default "$nvm_target" || log_warn "nvm alias default ${nvm_target} returned non-zero status"
    fi
  else
    nvm_install_rc=1
  fi
  set -eu
  if command -v node >/dev/null 2>&1; then
    installed_ver="$(node -v 2>/dev/null || true)"
    stripped="${installed_ver#v}"
    maj="${stripped%%.*}"
    if [[ "$maj" =~ ^[0-9]+$ ]]; then
      installed_major="$maj"
    fi
  fi
  if (( installed_major < 18 )); then
    log_err "Failed to install Node.js >= 18 via nvm (exit=${nvm_install_rc}, active=${installed_ver:-none})"
    return 1
  fi
  if [[ "$nvm_install_rc" -ne 0 ]]; then
    log_warn "nvm install ${nvm_target} exited with ${nvm_install_rc}, but Node.js ${installed_ver} is active (continuing)"
  fi
  log_ok "Installed Node.js $(node -v) via nvm (${NVM_NODEJS_ORG_MIRROR_DEFAULT})"
}

ensure_root_symlinks() {
  if [[ "$DRY_RUN" -eq 1 || "$(id -u)" -ne 0 ]]; then
    return 0
  fi
  if [[ ! -d /usr/local/bin || ! -w /usr/local/bin ]]; then
    return 0
  fi

  local bin_name bin_path
  for bin_name in ant-eyes node npm; do
    if command -v "$bin_name" >/dev/null 2>&1; then
      bin_path="$(command -v "$bin_name")"
      if [[ "$bin_path" != "/usr/local/bin/${bin_name}" && ( ! -e "/usr/local/bin/${bin_name}" || -L "/usr/local/bin/${bin_name}" ) ]]; then
        ln -sf "$bin_path" "/usr/local/bin/${bin_name}"
      fi
    fi
  done
}

run_online_mode() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  local arch glibc_ver node_status node_major node_ver
  arch="$(detect_arch)"
  glibc_ver="$(detect_glibc_version)"
  node_status="$(detect_node_status)"
  node_major="${node_status%%|*}"
  node_ver="${node_status#*|}"

  log_info "Mode: online | Arch: ${arch} | glibc: ${glibc_ver:-unknown}"

  if (( node_major >= 18 )); then
    activate_nvm_in_parent_shell
    log_ok "Detected Node.js ${node_ver} (>= 18), skipping nvm/Node.js installation"
  else
    if (( node_major > 0 )); then
      log_warn "Detected Node.js ${node_ver} (< 18); upgrading via nvm to Node.js ${NODE_VERSION}"
    else
      log_info "Node.js not found; planning nvm + Node.js ${NODE_VERSION} installation"
    fi

    if [[ -n "$glibc_ver" ]] && is_glibc_lt_228 "$glibc_ver"; then
      install_node_online_glibc217 "$arch" "$glibc_ver"
    else
      install_node_online_standard
    fi
  fi

  run_cmd npm config set registry "$NPM_CHINA_REGISTRY"
  run_cmd npm install -g ant-eyes --registry="$NPM_CHINA_REGISTRY"
  ensure_root_symlinks
  run_cmd ant-eyes --version

  log_ok "ant-eyes online bootstrap completed"
}

find_first_match() {
  local dir="$1" pattern="$2"
  find "$dir" -maxdepth 1 \( -type f -o -type l \) -name "$pattern" 2>/dev/null | sort | head -n 1 || true
}

extract_archive_to_dir() {
  local archive="$1" dest="$2"
  mkdir -p "$dest"
  case "$archive" in
    *.tar.xz|*.txz)
      if ! command -v xz >/dev/null 2>&1; then
        log_err "Cannot extract ${archive}: 'xz' binary is missing (install xz-utils/xz or bundle a .tar.gz archive)"
        return 1
      fi
      tar -xJf "$archive" -C "$dest" --strip-components=1
      ;;
    *.tar.gz|*.tgz)
      tar -xzf "$archive" -C "$dest" --strip-components=1
      ;;
    *)
      log_err "Unsupported archive format: ${archive}"
      return 1
      ;;
  esac
}

register_offline_repo() {
  local src_repo="$1"
  local pkg_mgr="$2"
  local repo_kind=""

  if [[ -f "${src_repo}/Packages.gz" || -f "${src_repo}/Packages" ]]; then
    repo_kind="deb"
  elif [[ -d "${src_repo}/repodata" ]]; then
    repo_kind="rpm"
  elif [[ "$pkg_mgr" == "apt" ]]; then
    repo_kind="deb"
  elif [[ "$pkg_mgr" == "dnf" || "$pkg_mgr" == "yum" ]]; then
    repo_kind="rpm"
  fi

  if [[ -z "$repo_kind" ]]; then
    log_warn "Could not determine offline repository format (repodata/ or Packages.gz) for ${src_repo}"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] mkdir -p %q && cp -a %q/. %q/\n' "$OFFLINE_REPO_TARGET" "$src_repo" "$OFFLINE_REPO_TARGET"
    if [[ "$repo_kind" == "deb" ]]; then
      printf '[DRY-RUN] Write /etc/apt/sources.list.d/ant-eyes-offline.list -> deb [trusted=yes] file:%s ./\n' "$OFFLINE_REPO_TARGET"
      printf '[DRY-RUN] apt-get update -qq -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ant-eyes-offline.list -o Dir::Etc::sourceparts=-\n'
    else
      printf '[DRY-RUN] Write /etc/yum.repos.d/ant-eyes-offline.repo -> baseurl=file://%s\n' "$OFFLINE_REPO_TARGET"
      local rpm_bin="yum"
      if [[ "$pkg_mgr" == "dnf" ]]; then
        rpm_bin="dnf"
      fi
      printf '[DRY-RUN] %s makecache --disablerepo=* --enablerepo=ant-eyes-offline\n' "$rpm_bin"
    fi
    return 0
  fi

  mkdir -p "$OFFLINE_REPO_TARGET"
  cp -a "${src_repo}/." "${OFFLINE_REPO_TARGET}/"

  if [[ "$repo_kind" == "deb" ]]; then
    local apt_file="/etc/apt/sources.list.d/ant-eyes-offline.list"
    mkdir -p "$(dirname "$apt_file")"
    printf 'deb [trusted=yes] file:%s ./\n' "$OFFLINE_REPO_TARGET" > "$apt_file"
    if command -v apt-get >/dev/null 2>&1; then
      apt-get update -qq -o "Dir::Etc::sourcelist=${apt_file}" -o "Dir::Etc::sourceparts=-"
    fi
    log_ok "Registered DEB offline repository at ${apt_file} -> ${OFFLINE_REPO_TARGET}"
  else
    local yum_file="/etc/yum.repos.d/ant-eyes-offline.repo"
    mkdir -p "$(dirname "$yum_file")"
    cat > "$yum_file" <<EOF
[ant-eyes-offline]
name=ant-eyes Offline Local Repository
baseurl=file://${OFFLINE_REPO_TARGET}
enabled=1
gpgcheck=0
priority=1
EOF
    if command -v dnf >/dev/null 2>&1; then
      dnf makecache -q --disablerepo='*' --enablerepo='ant-eyes-offline'
    elif command -v yum >/dev/null 2>&1; then
      yum makecache -q --disablerepo='*' --enablerepo='ant-eyes-offline'
    fi
    log_ok "Registered RPM offline repository at ${yum_file} -> ${OFFLINE_REPO_TARGET}"
  fi
}

run_offline_mode() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"

  if [[ ! -d "$OFFLINE_DIR" ]]; then
    log_err "Offline bundle directory does not exist: ${OFFLINE_DIR}"
    exit 1
  fi
  OFFLINE_DIR="$(cd "$OFFLINE_DIR" && pwd)"

  local runtime_dir="${OFFLINE_DIR}/runtime"
  local repo_src_dir="${OFFLINE_DIR}/offline-repo"

  if [[ ! -d "$runtime_dir" ]]; then
    log_err "Missing runtime/ directory inside offline bundle: ${runtime_dir}"
    exit 1
  fi

  local arch node_arch pkg_mgr glibc_ver node_status node_major node_ver
  arch="$(detect_arch)"
  node_arch="$(to_node_arch "$arch")"
  pkg_mgr="$(detect_pkg_manager)"
  glibc_ver="$(detect_glibc_version)"
  node_status="$(detect_node_status)"
  node_major="${node_status%%|*}"
  node_ver="${node_status#*|}"

  local nvm_archive node_tarball ant_tgz npm_cache_dir
  nvm_archive="$(find_first_match "$runtime_dir" 'nvm*.tar.gz')"
  if [[ -n "$glibc_ver" ]] && is_glibc_lt_228 "$glibc_ver" && [[ "$node_arch" == "x64" ]]; then
    node_tarball="$(find_first_match "$runtime_dir" "node-v*-linux-${node_arch}-glibc-217.tar.gz")"
    if [[ -z "${node_tarball:-}" ]]; then
      node_tarball="$(find_first_match "$runtime_dir" "node-v*-linux-${node_arch}-glibc-217.tar.*")"
    fi
  fi
  if [[ -z "${node_tarball:-}" ]]; then
    node_tarball="$(find_first_match "$runtime_dir" "node-v*-linux-${node_arch}*.tar.gz")"
  fi
  if [[ -z "${node_tarball:-}" ]]; then
    node_tarball="$(find_first_match "$runtime_dir" "node-v*-linux-${node_arch}*.tar.*")"
  fi
  ant_tgz="$(find_first_match "$runtime_dir" 'ant-eyes-*.tgz')"
  npm_cache_dir="${runtime_dir}/npm-cache"

  if [[ -z "$ant_tgz" ]]; then
    log_err "Missing ant-eyes-*.tgz tarball in ${runtime_dir}"
    exit 1
  fi

  log_info "Mode: offline | Bundle: ${OFFLINE_DIR} | Arch: ${arch} (${node_arch})"
  log_info "Found runtime tarball: $(basename "$ant_tgz")"

  if (( node_major >= 18 )); then
    activate_nvm_in_parent_shell
    log_ok "Detected Node.js ${node_ver} (>= 18), skipping offline Node extraction"
  else
    if [[ -z "$node_tarball" ]]; then
      log_err "Node.js >= 18 not installed and no matching Node tarball for linux-${node_arch} found in ${runtime_dir}"
      exit 1
    fi

    if [[ -n "$glibc_ver" ]] && is_glibc_lt_228 "$glibc_ver" && [[ "$node_tarball" != *glibc-217* ]]; then
      log_warn "Detected glibc ${glibc_ver} (< 2.28), but offline tarball $(basename "$node_tarball") is not a glibc-217 build."
    fi

    local base_node node_ver_dir
    base_node="$(basename "$node_tarball")"
    if [[ "$base_node" =~ ^(node-(v[0-9]+\.[0-9]+\.[0-9]+)) ]]; then
      node_ver_dir="${BASH_REMATCH[2]}"
    else
      node_ver_dir="v${NODE_VERSION#v}"
    fi

    if [[ "$DRY_RUN" -eq 1 ]]; then
      if [[ -n "$nvm_archive" ]]; then
        printf '[DRY-RUN] Extract nvm archive %s into %s\n' "$nvm_archive" "$NVM_DIR"
      fi
      printf '[DRY-RUN] Extract Node binary %s into %s/versions/node/%s\n' \
        "$node_tarball" "$NVM_DIR" "$node_ver_dir"
      printf '[DRY-RUN] Activate Node %s via nvm alias default %s\n' "$node_ver_dir" "$node_ver_dir"
      upsert_nvm_profile
    else
      if [[ -n "$nvm_archive" && ! -s "${NVM_DIR}/nvm.sh" ]]; then
        extract_archive_to_dir "$nvm_archive" "$NVM_DIR"
      fi
      mkdir -p "${NVM_DIR}/versions/node/${node_ver_dir}"
      extract_archive_to_dir "$node_tarball" "${NVM_DIR}/versions/node/${node_ver_dir}"
      upsert_nvm_profile
      if [[ -s "${NVM_DIR}/nvm.sh" ]]; then
        set +eu
        # shellcheck source=/dev/null
        . "${NVM_DIR}/nvm.sh" || log_warn "nvm.sh returned non-zero status while loading (continuing)"
        if declare -F nvm >/dev/null 2>&1 || command -v nvm >/dev/null 2>&1; then
          nvm use "$node_ver_dir" || log_warn "nvm use ${node_ver_dir} returned non-zero status (activating PATH directly)"
          nvm alias default "$node_ver_dir" || log_warn "nvm alias default ${node_ver_dir} returned non-zero status"
        fi
        set -eu
      fi
      if [[ "$(node -v 2>/dev/null || true)" != "${node_ver_dir}"* ]] && [[ -d "${NVM_DIR}/versions/node/${node_ver_dir}/bin" ]]; then
        export PATH="${NVM_DIR}/versions/node/${node_ver_dir}/bin:${PATH}"
      fi
      if ! command -v node >/dev/null 2>&1; then
        log_err "Failed to locate offline Node.js binary in ${NVM_DIR}/versions/node/${node_ver_dir}/bin"
        return 1
      fi
      log_ok "Installed offline Node.js $(node -v)"
    fi
  fi

  if [[ -d "$npm_cache_dir" ]]; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      run_cmd npm install -g --offline --cache "$npm_cache_dir" --registry="$NPM_CHINA_REGISTRY" "$ant_tgz"
    elif [[ -w "$npm_cache_dir" ]]; then
      npm_config_update_notifier=false npm install -g --offline --cache "$npm_cache_dir" --registry="$NPM_CHINA_REGISTRY" "$ant_tgz"
    else
      local tmp_npm_cache
      tmp_npm_cache="$(mktemp -d)"
      cp -a "${npm_cache_dir}/." "${tmp_npm_cache}/"
      npm_config_update_notifier=false npm install -g --offline --cache "$tmp_npm_cache" --registry="$NPM_CHINA_REGISTRY" "$ant_tgz"
      rm -rf "$tmp_npm_cache"
    fi
  else
    npm_config_update_notifier=false run_cmd npm install -g --offline "$ant_tgz"
  fi
  ensure_root_symlinks
  run_cmd ant-eyes --version

  if [[ -d "$repo_src_dir" ]]; then
    register_offline_repo "$repo_src_dir" "$pkg_mgr"
  else
    log_warn "No offline-repo/ directory found in ${OFFLINE_DIR}; skipping OS repo registration"
  fi

  log_ok "ant-eyes offline bootstrap completed"
}

main() {
  parse_args "$@"
  if [[ "$MODE" == "offline" ]]; then
    run_offline_mode
  else
    run_online_mode
  fi
}

main "$@"
