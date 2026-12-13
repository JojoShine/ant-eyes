# Changelog

All notable changes to `ant-eyes` are documented in this file.

## [4.0.0] - 2026-12-13

### Added & Rewritten
- **TypeScript ESM Architecture**: Complete rewrite targeting Node.js `>= 18`, bundled via `tsup` into `dist/cli.js` with zero `node-gyp` / native C++ dependencies (`commander` + `@clack/prompts` only).
- **Single-Source Registry & Dual Entry**: Unified `src/registry.ts` driving both the interactive TUI panel (`ant-eyes`) and direct CLI subcommands (`--json`, `--dry-run`, `-y/--yes`, `--auto-install`, `--no-color`), plus legacy v2/v3 command migration hints (`check`, `manage`, `certbot`, `renew-cert`, `manage-cert`).
- **5 Core Operational Modules**:
  - `sys`: `status` (CPU/mem/swap/disk/inode/load/processes/failed units), `cron`, `time`, `disk` (OS-disk guarded UUID formatting/mounting + `/etc/fstab` backup), and `repo` (check/switch Aliyun & TUNA mirrors, CentOS 7 Vault+EPEL, offline repo load & restore).
  - `net`: `info` (JSON + CentOS 7 text fallback), `arp`, `ports` (sensitive port public-exposure detection), and `probe` (DNS, ICMP, pure-Node TCP, HTTP/TLS, traceroute/tracepath).
  - `sec`: `fw` (`firewalld`/`ufw`/`iptables`), `rich`, `whitelist` (with `$SSH_CONNECTION` anti-lockout guard + `ban`/`unban`), `acl` (`ipset`, `hosts.{allow,deny}`, POSIX ACL), and `cert` (expiry scan + Certbot workflows).
  - `install`: 8 versioned single-node Docker Compose middlewares (`redis`, `postgresql`, `mysql`, `mongodb`, `minio`, `rustfs`, `kafka`, `rabbitmq`) with `--registry-prefix`, `--bind-host`, `--mem-limit`, `0600` `.env` secrets, `install ls`, `install manage`, plus native `docker`, zero-overwrite `nginx`, `nvm`, and `python` installers.
  - `ops`: `traffic` (live `/proc/net/dev` + top peers), `nginx-log` (auto-discovery + 6 security risk rules + slow requests), `io` (`D`-state, `/proc/diskstats` & `/proc/<pid>/io`, deleted open files, optional `smart`/`fio`), `audit` (SSH brute-force/`sudo`/sensitive file audit), and strictly read-only `threat` triage.
- **Emergency Guide Playbooks (`ant-eyes guide`)**: 5 interactive/JSON playbooks (`port-unreachable`, `high-cpu-load`, `disk-io-full`, `security-incident`, `middleware-unreachable`).
- **4-Level Dependency Engine (`src/core/deps.ts`)**: Automatic resolution across built-in `/proc`/`/sys` readers, healthy repo install, China mirror switch, and offline repo fallback.
- **Bare-Metal & Air-Gapped Provisioning**:
  - `scripts/bootstrap.sh`: Zero-Node bootstrap supporting `--online` (China `nvm`/npm mirrors + CentOS 7 `glibc < 2.28` detection) and `--offline <bundle-dir>` (offline Node/`ant-eyes` install + `/opt/ant-eyes/offline-repo` registration).
  - `scripts/build-offline-bundle.sh`: Docker-backed offline full-repo bundle builder for `ubuntu22`, `rocky8`, `centos7`, and `kylin10` (`x86_64` / `aarch64`) generating `repodata/` or `Packages.gz` for all 13 diagnostic/utility packages.
