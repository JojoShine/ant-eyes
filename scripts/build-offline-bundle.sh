#!/usr/bin/env bash
set -euo pipefail

# ant-eyes v4 Offline Full-Repo Bundle Builder
# Builds ant-eyes-offline-<distro>-<arch>.tar.gz containing:
#   - bootstrap.sh
#   - runtime/ (nvm archive, Node.js prebuilt tarball, ant-eyes.tgz, npm-cache/)
#   - offline-repo/ (full recursive RPM or DEB package tree + repodata/ or Packages.gz)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

NVM_VERSION="0.40.1"
DEFAULT_NODE_VERSION="20.18.1"
DEFAULT_OUTPUT_DIR="./dist-offline"

DISTRO=""
ARCH=""
NODE_VERSION="$DEFAULT_NODE_VERSION"
OUTPUT_DIR="$DEFAULT_OUTPUT_DIR"
DRY_RUN=0

usage() {
  cat <<'EOF'
ant-eyes v4 Offline Bundle Builder

Usage:
  build-offline-bundle.sh --distro <distro> [--arch <arch>] [options]

Options:
  --distro <ubuntu22|rocky8|centos7|kylin10>
                            Target Linux distribution (required)
  --arch <x86_64|aarch64>   Target CPU architecture (default: normalized host arch)
  --node-version <ver>      Node.js version to bundle (default: 20.18.1)
  --output-dir <dir>        Output directory for generated .tar.gz (default: ./dist-offline)
  --dry-run                 Print full build plan, package list, and output archive path without running Docker/network
  -h, --help                Show this help message and exit

Environment overrides:
  UBUNTU22_DOCKER_IMAGE     Override Ubuntu 22.04 builder image (default: ubuntu:22.04)
  ROCKY8_DOCKER_IMAGE       Override Rocky 8 builder image (default: rockylinux:8)
  CENTOS7_DOCKER_IMAGE      Override CentOS 7 builder image (default: centos:7)
  KYLIN10_DOCKER_IMAGE      Override Kylin V10 builder image (default: rockylinux:8)

Examples:
  bash scripts/build-offline-bundle.sh --distro ubuntu22 --arch x86_64 --dry-run
  bash scripts/build-offline-bundle.sh --distro rocky8 --arch aarch64 --output-dir ./dist-offline
EOF
}

log_info() { printf '[INFO] %s\n' "$*"; }
log_ok() { printf '[OK]   %s\n' "$*"; }
log_warn() { printf '[WARN] %s\n' "$*" >&2; }
log_err() { printf '[ERR]  %s\n' "$*" >&2; }

default_host_arch() {
  local raw
  raw="$(uname -m)"
  case "$raw" in
    x86_64|amd64) printf 'x86_64' ;;
    aarch64|arm64) printf 'aarch64' ;;
    *) printf '%s' "$raw" ;;
  esac
}

parse_args() {
  local arch_explicit=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --distro)
        if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == -* ]]; then
          log_err "--distro requires a value (ubuntu22|rocky8|centos7|kylin10)"
          exit 1
        fi
        DISTRO="$2"
        shift 2
        ;;
      --distro=*)
        DISTRO="${1#*=}"
        shift
        ;;
      --arch)
        if [[ $# -lt 2 || "${2:-}" == -* ]]; then
          log_err "--arch requires a value (x86_64|aarch64)"
          exit 1
        fi
        ARCH="$2"
        arch_explicit=1
        shift 2
        ;;
      --arch=*)
        ARCH="${1#*=}"
        arch_explicit=1
        shift
        ;;
      --node-version)
        if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == -* ]]; then
          log_err "--node-version requires a semantic version (e.g. 20.18.1)"
          exit 1
        fi
        NODE_VERSION="$2"
        shift 2
        ;;
      --node-version=*)
        NODE_VERSION="${1#*=}"
        shift
        ;;
      --output-dir)
        if [[ $# -lt 2 || -z "${2:-}" || "${2:-}" == -* ]]; then
          log_err "--output-dir requires a directory path"
          exit 1
        fi
        OUTPUT_DIR="$2"
        shift 2
        ;;
      --output-dir=*)
        OUTPUT_DIR="${1#*=}"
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
        log_err "Unknown option: $1"
        usage >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$DISTRO" ]]; then
    log_err "Missing required --distro <ubuntu22|rocky8|centos7|kylin10>"
    usage >&2
    exit 1
  fi

  case "$DISTRO" in
    ubuntu22|rocky8|centos7|kylin10) ;;
    *)
      log_err "Unsupported --distro '${DISTRO}': expected ubuntu22, rocky8, centos7, or kylin10"
      exit 1
      ;;
  esac

  if [[ "$arch_explicit" -eq 0 ]]; then
    ARCH="$(default_host_arch)"
  fi

  case "$ARCH" in
    x86_64|aarch64) ;;
    *)
      log_err "Unsupported --arch '${ARCH}': expected x86_64 or aarch64"
      exit 1
      ;;
  esac

  NODE_VERSION="${NODE_VERSION#v}"
  if [[ ! "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    log_err "Invalid --node-version '${NODE_VERSION}': expected semver X.Y.Z (e.g. 20.18.1)"
    exit 1
  fi

  if [[ -z "$OUTPUT_DIR" ]]; then
    log_err "--output-dir cannot be empty"
    exit 1
  fi
}

download_with_fallback() {
  local primary="$1" fallback="$2" dest="$3"
  log_info "Downloading $(basename "$dest") ..."
  if curl -fSL --connect-timeout 15 --retry 2 "$primary" -o "$dest"; then
    return 0
  fi
  if [[ -n "$fallback" ]]; then
    log_warn "Primary download failed (${primary}), trying fallback ${fallback} ..."
    curl -fSL --connect-timeout 15 --retry 2 "$fallback" -o "$dest"
    return $?
  fi
  return 1
}

read_package_version() {
  local pkg_json="${REPO_ROOT}/package.json"
  sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' "$pkg_json" | head -n 1
}

main() {
  parse_args "$@"

  local docker_platform node_arch repo_type index_tool docker_image pkg_list
  case "$ARCH" in
    x86_64)
      docker_platform="linux/amd64"
      node_arch="x64"
      ;;
    aarch64)
      docker_platform="linux/arm64"
      node_arch="arm64"
      ;;
  esac

  case "$DISTRO" in
    ubuntu22)
      docker_image="${UBUNTU22_DOCKER_IMAGE:-ubuntu:22.04}"
      repo_type="deb"
      index_tool="dpkg-scanpackages -> Packages.gz"
      pkg_list="sysstat traceroute dnsutils net-tools iproute2 lsof acl smartmontools fio chrony openssl curl tar"
      ;;
    rocky8)
      docker_image="${ROCKY8_DOCKER_IMAGE:-rockylinux:8}"
      repo_type="rpm"
      index_tool="createrepo_c -> repodata/"
      pkg_list="sysstat traceroute bind-utils net-tools iproute lsof acl smartmontools fio chrony openssl curl tar"
      ;;
    centos7)
      docker_image="${CENTOS7_DOCKER_IMAGE:-centos:7}"
      repo_type="rpm"
      index_tool="createrepo -> repodata/"
      pkg_list="sysstat traceroute bind-utils net-tools iproute lsof acl smartmontools fio chrony openssl curl tar"
      ;;
    kylin10)
      docker_image="${KYLIN10_DOCKER_IMAGE:-rockylinux:8}"
      repo_type="rpm"
      index_tool="createrepo_c -> repodata/"
      pkg_list="sysstat traceroute bind-utils net-tools iproute lsof acl smartmontools fio chrony openssl curl tar"
      ;;
  esac

  local node_tarball node_primary_url node_fallback_url
  if [[ "$DISTRO" == "centos7" && "$ARCH" == "x86_64" ]]; then
    node_tarball="node-v${NODE_VERSION}-linux-x64-glibc-217.tar.gz"
    node_primary_url="https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}/${node_tarball}"
    node_fallback_url=""
  else
    if [[ "$DISTRO" == "centos7" && "$ARCH" == "aarch64" ]]; then
      log_warn "CentOS 7 glibc 2.17 unofficial Node >= 18 builds are only published for x86_64; using standard aarch64 tarball."
    fi
    node_tarball="node-v${NODE_VERSION}-linux-${node_arch}.tar.gz"
    node_primary_url="https://npmmirror.com/mirrors/node/v${NODE_VERSION}/${node_tarball}"
    node_fallback_url="https://nodejs.org/dist/v${NODE_VERSION}/${node_tarball}"
  fi

  local nvm_tarball="nvm-${NVM_VERSION}.tar.gz"
  local nvm_primary_url="https://gitee.com/mirrors/nvm/repository/archive/v${NVM_VERSION}.tar.gz"
  local nvm_fallback_url="https://github.com/nvm-sh/nvm/archive/refs/tags/v${NVM_VERSION}.tar.gz"

  local pkg_ver bundle_name archive_path
  pkg_ver="$(read_package_version)"
  pkg_ver="${pkg_ver:-4.0.0}"
  bundle_name="ant-eyes-offline-${DISTRO}-${ARCH}"
  archive_path="${OUTPUT_DIR%/}/${bundle_name}.tar.gz"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    cat <<EOF
[DRY-RUN] ant-eyes Offline Bundle Build Plan
  Distro           : ${DISTRO}
  Architecture     : ${ARCH} (${docker_platform} / node-${node_arch})
  Node.js version  : v${NODE_VERSION}
  Docker builder   : ${docker_image}
  Repository type  : ${repo_type} (${index_tool})
  Output archive   : ${archive_path}

[DRY-RUN] Bundle Layout (${bundle_name}/):
  - bootstrap.sh
  - README-OFFLINE.txt
  - runtime/${nvm_tarball}
  - runtime/${node_tarball}
  - runtime/ant-eyes-${pkg_ver}.tgz
  - runtime/npm-cache/
  - offline-repo/ (${pkg_list})

[DRY-RUN] Planned Steps:
  1. npm run build && npm pack --pack-destination <staging>/runtime
  2. Download nvm archive (${nvm_primary_url})
  3. Download Node.js binary (${node_primary_url})
  4. Warm offline npm cache for ant-eyes-${pkg_ver}.tgz (runtime/npm-cache)
  5. Run docker run --rm --platform ${docker_platform} ${docker_image} to download recursive dependencies and build ${index_tool}
  6. tar -czf ${archive_path} -C <work_dir> ${bundle_name}
EOF
    exit 0
  fi

  for required_bin in docker npm tar curl; do
    if ! command -v "$required_bin" >/dev/null 2>&1; then
      log_err "Required build tool not found in PATH: ${required_bin}"
      exit 1
    fi
  done

  mkdir -p "$OUTPUT_DIR"
  local abs_output_dir work_dir bundle_dir runtime_dir repo_dir tmp_npm_prefix
  abs_output_dir="$(cd "$OUTPUT_DIR" && pwd)"
  archive_path="${abs_output_dir}/${bundle_name}.tar.gz"

  work_dir="$(mktemp -d)"
  trap 'rm -rf "$work_dir"' EXIT

  bundle_dir="${work_dir}/${bundle_name}"
  runtime_dir="${bundle_dir}/runtime"
  repo_dir="${bundle_dir}/offline-repo"
  tmp_npm_prefix="${work_dir}/npm-prefix"

  mkdir -p "$runtime_dir" "$repo_dir" "$tmp_npm_prefix"

  log_info "Building dist/cli.js and packing ant-eyes-${pkg_ver}.tgz ..."
  (
    cd "$REPO_ROOT"
    npm run build
    npm pack --pack-destination "$runtime_dir" >/dev/null
  )

  local packed_tgz
  packed_tgz="$(find "$runtime_dir" -maxdepth 1 -name 'ant-eyes-*.tgz' | head -n 1)"
  if [[ -z "$packed_tgz" ]]; then
    log_err "Failed to produce ant-eyes-*.tgz in ${runtime_dir}"
    exit 1
  fi

  log_info "Populating offline npm cache for $(basename "$packed_tgz") ..."
  npm install -g --prefix "$tmp_npm_prefix" --cache "${runtime_dir}/npm-cache" "$packed_tgz" --registry=https://registry.npmmirror.com

  download_with_fallback "$nvm_primary_url" "$nvm_fallback_url" "${runtime_dir}/${nvm_tarball}"
  download_with_fallback "$node_primary_url" "$node_fallback_url" "${runtime_dir}/${node_tarball}"

  cp "${SCRIPT_DIR}/bootstrap.sh" "${bundle_dir}/bootstrap.sh"
  chmod +x "${bundle_dir}/bootstrap.sh"

  local repo_label
  if [[ "$repo_type" == "deb" ]]; then
    repo_label="DEB"
  else
    repo_label="RPM"
  fi

  cat > "${bundle_dir}/README-OFFLINE.txt" <<EOF
ant-eyes v${pkg_ver} Offline Bundle (${DISTRO} / ${ARCH})
=======================================================

1. Extract this archive on the target offline server:
   tar -xzf ${bundle_name}.tar.gz
   cd ${bundle_name}

2. Run the zero-prerequisite offline installer:
   sudo bash bootstrap.sh --offline .

This will:
  - Install nvm + Node.js v${NODE_VERSION} from ./runtime/ (if Node >= 18 is missing)
  - Install ant-eyes offline from ./runtime/$(basename "$packed_tgz")
  - Copy ./offline-repo/ to /opt/ant-eyes/offline-repo and register it with ${repo_label}
EOF

  log_info "Downloading recursive ${repo_type} packages using ${docker_image} (${docker_platform}) ..."
  if [[ "$repo_type" == "deb" ]]; then
    docker run --rm --platform "$docker_platform" \
      -v "${repo_dir}:/repo" \
      -e DEBIAN_FRONTEND=noninteractive \
      -e PKG_LIST="$pkg_list" \
      "$docker_image" \
      bash -euo pipefail -c '
        apt-get update -qq
        apt-get install -y -qq --no-install-recommends dpkg-dev apt-rdepends ca-certificates >/dev/null
        cd /repo
        deps="$(apt-rdepends $PKG_LIST 2>/dev/null | grep -v "^ " | sort -u || echo "$PKG_LIST")"
        for pkg in $deps; do
          apt-get download "$pkg" >/dev/null 2>&1 || true
        done
        for pkg in $PKG_LIST; do
          echo "Downloading required package: $pkg"
          apt-get download "$pkg" >/dev/null
        done
        dpkg-scanpackages . /dev/null | gzip -9c > Packages.gz
        ls -1 /repo/*.deb >/dev/null
      '
  elif [[ "$DISTRO" == "centos7" ]]; then
    docker run --rm --platform "$docker_platform" \
      -v "${repo_dir}:/repo" \
      -e PKG_LIST="$pkg_list" \
      -e TARGET_ARCH="$ARCH" \
      "$docker_image" \
      bash -euo pipefail -c '
        if [[ "$TARGET_ARCH" == "aarch64" ]]; then
          VAULT_ROOT="https://mirrors.aliyun.com/centos-vault/altarch/7.9.2009"
        else
          VAULT_ROOT="https://mirrors.aliyun.com/centos-vault/7.9.2009"
        fi
        rm -f /etc/yum.repos.d/CentOS-*.repo /etc/yum.repos.d/epel*.repo
        cat > /etc/yum.repos.d/CentOS-Base.repo <<REPOEOF
[base]
name=CentOS-7 - Base - Vault Mirror
baseurl=${VAULT_ROOT}/os/\$basearch/
gpgcheck=0
enabled=1

[updates]
name=CentOS-7 - Updates - Vault Mirror
baseurl=${VAULT_ROOT}/updates/\$basearch/
gpgcheck=0
enabled=1

[extras]
name=CentOS-7 - Extras - Vault Mirror
baseurl=${VAULT_ROOT}/extras/\$basearch/
gpgcheck=0
enabled=1
REPOEOF
        cat > /etc/yum.repos.d/epel.repo <<REPOEOF
[epel]
name=Extra Packages for Enterprise Linux 7 - \$basearch
baseurl=https://mirrors.aliyun.com/epel-archive/7/\$basearch/
enabled=1
gpgcheck=0
REPOEOF
        yum clean all -q
        yum makecache -q
        yum install -y -q createrepo yum-utils
        repotrack -a "$TARGET_ARCH" -p /repo $PKG_LIST || yumdownloader --resolve --destdir=/repo $PKG_LIST
        createrepo /repo
      '
  else
    docker run --rm --platform "$docker_platform" \
      -v "${repo_dir}:/repo" \
      -e PKG_LIST="$pkg_list" \
      "$docker_image" \
      bash -euo pipefail -c '
        dnf install -y -q createrepo_c dnf-plugins-core epel-release || dnf install -y -q createrepo_c dnf-plugins-core
        dnf download --resolve --alldeps --destdir=/repo $PKG_LIST
        createrepo_c /repo
      '
  fi

  log_info "Creating archive ${archive_path} ..."
  tar -czf "$archive_path" -C "$work_dir" "$bundle_name"
  log_ok "Offline bundle created: ${archive_path}"
}

main "$@"
