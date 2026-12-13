# ant-eyes v4.0.0

English | [简体中文](./README.md)

Zero-daemon, pure-CLI Linux server troubleshooting, security operations, and single-node middleware deployment tool built for environments without convenient AI access. Driven by a single command registry powering both an interactive TUI wizard and scriptable subcommands (tables or `--json`).

---

## Positioning & Anti-Panel Design Red Lines

1. **Zero Daemon, Zero Listening Ports**: Never starts a background service or listens on any web/management port; exits cleanly and frees all resources immediately.
2. **Zero Private State Database**: Stores no hidden state; operates directly on native Linux config files and transparent `/opt/ant-eyes/services/<name>-<port>/docker-compose.yml` directories that keep running even if `ant-eyes` is uninstalled.
3. **Never Overwrites Business Nginx Sites**: `install nginx` and `ops nginx-log` never modify or overwrite existing Nginx `server` blocks or business routes.
4. **Transparent & Auditable Writes**: Write commands preview underlying native commands or Compose bundles, support `--dry-run`, back up modified files (`.ant-eyes.bak.<YYYYMMDDHHMMSS>`), and enforce `$SSH_CONNECTION` anti-lockout checks on firewall/whitelist updates.
5. **Zero Native C++ Addons**: Runtime depends solely on pure-JS `commander` and `@clack/prompts` (no `node-gyp` compilation required).

---

## Quick Start

### Option 1: Zero-Prerequisite Bootstrap (Bare-Metal Linux without Node.js)

`scripts/bootstrap.sh` checks whether `node >= 18` is installed; if missing or outdated, it installs `nvm` + Node.js LTS using China mirrors (`NVM_SOURCE=https://gitee.com/mirrors/nvm.git`, `NVM_NODEJS_ORG_MIRROR=https://npmmirror.com/mirrors/node`), configures `https://registry.npmmirror.com`, and installs `ant-eyes` globally (with automatic CentOS 7 `glibc 2.17 < 2.28` detection and `unofficial-builds.nodejs.org` glibc-217 guidance):

```bash
bash scripts/bootstrap.sh --online
# Preview planned steps without touching the system
bash scripts/bootstrap.sh --dry-run
```

### Option 2: Direct Install (Node.js >= 18 Already Available)

```bash
npm install -g ant-eyes --registry=https://registry.npmmirror.com
ant-eyes --version
```

### Option 3: Offline Full-Repo Bundle Build & Air-Gapped Install

Build a self-contained tarball on an online host (Docker required) containing `bootstrap.sh`, `runtime/` (`nvm`, target-arch Node binary, `ant-eyes-<ver>.tgz`, offline `npm-cache`), and `offline-repo/` (full recursive dependency tree with `repodata/` or `Packages.gz`):

```bash
# 1. Build offline bundle (distros: ubuntu22 | rocky8 | centos7 | kylin10; arch: x86_64 | aarch64)
bash scripts/build-offline-bundle.sh --distro ubuntu22 --arch x86_64

# 2. Extract on the air-gapped server and run offline bootstrap
tar -xzf dist-offline/ant-eyes-offline-ubuntu22-x86_64.tar.gz
sudo bash ant-eyes-offline-ubuntu22-x86_64/bootstrap.sh --offline ./ant-eyes-offline-ubuntu22-x86_64
```

### Interactive TUI & Emergency Playbooks

```bash
ant-eyes                 # Launch interactive home panel (live host header + 5 module groups)
ant-eyes guide           # Interactive emergency troubleshooting playbooks
ant-eyes guide port-unreachable --json
```

Built-in 5 emergency playbooks (`guide`): `port-unreachable`, `high-cpu-load`, `disk-io-full`, `security-incident`, `middleware-unreachable`.

---

## Complete 5-Module Command Reference

| Module | Command | Mode | Description |
|---|---|---|---|
| **System (`sys`)** | `ant-eyes sys status` | Read | CPU, memory, swap, disk, inode, load average, top processes, failed systemd units |
| | `ant-eyes sys cron` | Write | List, add from presets, or delete `crontab` entries with 5-field validation |
| | `ant-eyes sys time` | Write | Inspect timezone and NTP/Chrony sync, switch timezone, trigger `makestep`/`ntpdate` |
| | `ant-eyes sys disk` | Write | Block devices/mounts overview; safe UUID formatting & `/etc/fstab` mount excluding OS disks |
| | `ant-eyes sys repo` | Write | Check repo health, switch Aliyun/TUNA mirrors (incl. C7 Vault+EPEL), load offline repo, or restore |
| **Network (`net`)** | `ant-eyes net info` | Read | NIC state, IPv4/IPv6, MAC, MTU, speed, rx/tx errors & drops, routing table, DNS |
| | `ant-eyes net arp` | Read | ARP/neighbor table with `FAILED` and duplicate-MAC anomaly alerts |
| | `ant-eyes net ports` | Read | Listening ports/PIDs, public-exposure warnings on sensitive ports, TCP states & top peers |
| | `ant-eyes net probe [target]` | Read | Combined DNS, ICMP ping, pure-Node TCP dial, HTTP/TLS cert check, and traceroute/tracepath |
| **Security (`sec`)** | `ant-eyes sec fw` | Write | Firewall status (`firewalld`/`ufw`/`iptables` fallback), SELinux/AppArmor, open/close ports |
| | `ant-eyes sec rich` | Write | Rich rules (allow/deny source CIDR, port forward, rate limit, custom rule, delete by index) |
| | `ant-eyes sec whitelist` | Write | Per-port CIDR whitelist with SSH anti-lockout guard plus `ban`/`unban` quick IP blocking |
| | `ant-eyes sec acl` | Write | `firewalld ipset`, `/etc/hosts.{allow,deny}`, and POSIX `getfacl`/`setfacl` |
| | `ant-eyes sec cert` | Write | Local SSL certificate expiry scan (`<30d WARN`, `<7d CRIT`) and Certbot install/issue/renew |
| **Install (`install`)** | `ant-eyes install ls` | Read | List Compose middleware instances deployed under `/opt/ant-eyes/services/` |
| | `ant-eyes install manage <inst>` | Write | Run `up`, `down`, `restart`, or `logs` on a deployed Compose instance |
| | `ant-eyes install <middleware>` | Write | Deploy 8 versioned single-node Compose middlewares (`--version`, `--port`, `--registry-prefix`, `--bind-host`, `--mem-limit`): `redis`, `postgresql`, `mysql`, `mongodb`, `minio`, `rustfs`, `kafka`, `rabbitmq` |
| | `ant-eyes install docker \| nginx \| nvm \| python` | Write | Native Docker CE, non-clobbering Nginx, `nvm`+Node.js, and Python 3+pip China mirror setup |
| **Ops (`ops`)** | `ant-eyes ops traffic` | Read | Real-time NIC RX/TX throughput, PPS, errors/drops (`q` quit, `--once` snapshot), top peers |
| | `ant-eyes ops nginx-log` | Read | Zero-invasion Nginx log discovery and streaming 6-rule security/slow-request analysis |
| | `ant-eyes ops io` | Read / Opt. Write | `D`-state processes, disk `await`/`%util`, per-process IO top 10, deleted open files, optional `smart`/`fio` |
| | `ant-eyes ops audit` | Read | SSH login & brute-force IP top 10, `sudo` audit, and 7-day sensitive account file changes |
| | `ant-eyes ops threat` | Strictly Read-Only | Crypto-miner signatures, hidden/deleted executables, pool connections, cron/preload/SUID triage |

---

## Global Flags

- `--json`: Emit structured JSON output (`ModuleResult<T>`)
- `--dry-run`: Preview planned commands and config files without modifying the host
- `-y, --yes`: Skip non-critical confirmation prompts (SSH anti-lockout & OS disk guards remain enforced)
- `--auto-install`: Automatically install missing diagnostic OS packages when a repo is healthy
- `--no-color`: Disable ANSI colors (also honors `NO_COLOR`)

---

## 4-Level Dependency Resolution (`core/deps.ts`)

1. **L1 Direct Built-in Readers**: Prefer `/proc`, `/sys`, and native Node.js APIs with zero external binary dependencies.
2. **L2 Existing Repo Auto-Install**: Probe `dnf`/`yum`/`apt` (including registered offline repo) and install missing packages upon confirmation or `--auto-install`.
3. **L3 Mirror Auto-Switch**: When default repos fail and network is reachable, back up existing configs, switch to Aliyun/TUNA mirrors (CentOS 7 Vault + EPEL), refresh cache, and install.
4. **L4 Air-Gapped Offline Guidance & Degraded Fallback**: Prompt `ant-eyes sys repo --load-offline <dir>` while returning degraded `/proc`/`/sys` diagnostics whenever possible.

---

## v2 / v3 → v4 Command Migration Table

Running legacy commands prints a clear migration hint and exits `0`:

| Legacy v2 / v3 Command | v4 Equivalent |
|---|---|
| `ant-eyes check --system` | `ant-eyes sys status` |
| `ant-eyes check --network` | `ant-eyes net info` / `ant-eyes net ports` |
| `ant-eyes check --security` | `ant-eyes ops audit` / `ant-eyes ops threat` |
| `ant-eyes check --firewall` / `manage firewall` | `ant-eyes sec fw` |
| `ant-eyes manage cron` | `ant-eyes sys cron` |
| `ant-eyes manage time` | `ant-eyes sys time` |
| `ant-eyes manage disk` | `ant-eyes sys disk` |
| `ant-eyes manage performance` | `ant-eyes ops io` |
| `ant-eyes certbot` / `renew-cert` / `manage-cert` | `ant-eyes sec cert` |

---

## Supported Distributions

| Distro | Package Manager | Notes |
|---|---|---|
| **CentOS 7 / 8+** (incl. Rocky / AlmaLinux) | `yum` / `dnf` | Auto-switches CentOS 7 to Vault + EPEL; `bootstrap.sh` detects `glibc 2.17 < 2.28` and guides/fetches glibc-217 builds |
| **Ubuntu 18–24** (incl. Debian 10–12) | `apt-get` | Codename-aware Aliyun/TUNA mirror templates; native `ufw` and `ip -j` parsing |
| **Kylin V10** | `dnf` / `yum` | Dedicated `kylin-ant-eyes.repo` mirror template and `firewalld` support |
| **UnionTech UOS** | `apt-get` / `dnf` | Automatic RPM/DEB variant detection with `uos-ant-eyes` mirror templates |

## License

[MIT](./LICENSE)
