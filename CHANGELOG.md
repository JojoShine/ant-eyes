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

---

## [3.2.0] - 2026-07-07

### Added
- 新增 `manage_firewall.sh` 防火墙管理模块
  - 支持 firewalld / ufw 双引擎自动检测
  - 端口开放/关闭（支持单端口、端口段、tcp/udp 协议）
  - 支持永久规则（`--permanent`）和临时规则
  - Rich 规则交互式构建（IP/网段/端口转发/限速等 7 种模板）
  - 服务管理（添加/移除 firewalld 服务）
  - 防火墙规则一键重载
- 注册 `manage firewall` 命令到 CLI

### Changed
- 更新 `install_minio.sh` 至 v2.3.0 镜像源优化版
  - 多源下载（dl.minio.org.cn / dl.min.io / GitHub / Gitee）
  - 架构检测（amd64/arm64）
  - 离线安装模式 + 网络诊断
  - 下载文件校验（文件大小检查）

---

## [2.0.0] - 2026-06-06

### Major Release: 架构重构和功能优化

#### Added
- 创建 `scripts/` 新目录结构，清晰分类功能模块
- 拆解原 `server_check.sh`（3910 行）为 11 个模块化脚本
  - 6 个检查模块（check_system, check_security, check_components, check_services, check_firewall, check_network）
  - 4 个管理模块（manage_cron, manage_time, manage_disk, manage_performance）
  - 1 个共享函数库（common.sh）
- 添加 `--system`、`--security` 等参数化选项支持 check 子命令
- 添加 `manage performance` 子命令用于磁盘性能检查
- 创建共享函数库，统一管理颜色定义和打印函数
- 创建英文版本 README（README.en.md）
- 创建 CHANGELOG 记录版本变更

#### Changed
- 重构目录结构：`installation/` → `scripts/`
  - `installation/services/` → `scripts/install/`
  - `installation/docker-compose/` → `scripts/compose/`
  - `installation/utils/certificate/` → `scripts/tools/`
  - 新建 `scripts/check/` 和 `scripts/manage/`
- 更新 `bin/install.js` 中所有脚本路由指向新目录
- 更新 `package.json` 的 `files` 字段，只包含必要的目录
- 简化并重写 README.md 和 README.en.md，更清晰的使用说明
- 移除大数据工具（spark、flink、doris）的相关代码

#### Removed
- 备份原 `server_check.sh` 和旧的 `installation/` 目录到 `.backup/`

#### Improved
- 代码可维护性：从单个 3910 行脚本分解为平均 300 行的模块脚本
- 项目结构清晰性：按功能模块分类，易于理解和扩展
- 代码复用性：提取公共函数到 `scripts/utils/common.sh`
- 文档完整性：添加英文版本和变更日志

---

## [1.2.1] - 2026-01-04

### Fixed
- 优化 server_check.sh 交互体验
- 修复 DNS 配置管理中的部分问题

### Added
- 新增 DNS 配置管理功能

---

## [1.2.0] - 2025-12-15

### Changed
- PostgreSQL 改为源码编译安装 18.2
- 所有数据库数据目录迁移到 `/data`

### Added
- 添加防火墙配置管理

---

## [1.1.0] - 2025-11-20

### Added
- 新增监控预警功能

---

## [1.0.6] - 2025-10-30

### Fixed
- 修复 NVM 安装兼容性问题

---

## [1.0.5] - 2025-09-15

### Fixed
- 修复 NVM 国内安装说明

---

## [1.0.4] 及更早版本

基础功能实现和持续优化。

---

## 版本升级指南

### 从 1.x 升级到 2.0.0

1. 卸载旧版本：
   ```bash
   npm uninstall -g ant-eyes
   ```

2. 安装新版本：
   ```bash
   npm install -g ant-eyes
   ```

3. 验证安装：
   ```bash
   ant-eyes --version
   ```

### 命令变更

不支持的旧命令已被新命令替代。大多数功能通过新的参数化选项仍然可用：

- `ant-eyes check --system` - 系统信息检查（原 check）
- `ant-eyes check --security` - 安全检查
- `ant-eyes manage cron` - Crontab 管理
- `ant-eyes manage time` - 时间同步
- `ant-eyes manage disk` - 磁盘管理
- `ant-eyes manage performance` - 磁盘性能检查
- `ant-eyes manage firewall` - 防火墙管理

---

## 计划中的功能 (Roadmap)

### 2.1.0（计划中）

- 添加日志模块和日志轮转
- 支持配置文件自定义
- 添加进度指示和等待动画
- 优化表格输出格式

### 2.2.0（计划中）

- 实现完整的 monitor 子命令
- 添加报告导出功能（JSON、HTML、PDF）
- 实现 --verbose 和 --quiet 日志级别

### 3.0.0（远期规划）

- 图形化 Web 界面
- API 接口支持
- 分布式部署支持
- 多服务器统一管理

---

## 反馈和建议

如有功能建议或问题反馈，请在 GitHub 上提交 Issue。
