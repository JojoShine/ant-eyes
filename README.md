# ant-eyes v4.0.0

[English](./README.en.md) | 简体中文

面向**不方便接入 AI 的 Linux 服务器现场**的零常驻、纯命令行服务器排错、安全运维与单机中间件部署工具。支持无参交互式向导（TUI）与脚本化子命令（表格 / `--json`）双入口同源驱动。

---

## 核心定位与反“重型面板”红线

1. **零常驻、零端口**：不启动任何后台守护进程，不监听任何 Web 或管理端口，执行完毕即退出释放资源。
2. **零私有状态库**：不维护自有数据库；所有操作直接读写 Linux 原生配置或标准透明的 `/opt/ant-eyes/services/<name>-<port>/docker-compose.yml`，卸载 `ant-eyes` 后已配置规则与中间件照常运行。
3. **绝不覆盖业务站点配置**：`install nginx` 与 `ops nginx-log` 绝不改写或覆盖宿主机已有 Nginx `server` 块与业务路由。
4. **写操作全透明可审计**：修改类命令先预览拟执行的原生命令或 Compose 配置、支持 `--dry-run`，并在变更关键文件（如 `/etc/fstab`、软件源、`hosts.allow`/`hosts.deny`）前自动创建 `.ant-eyes.bak.<YYYYMMDDHHMMSS>` 备份；白名单与富规则内置 `$SSH_CONNECTION` 防锁死校验。
5. **零原生 C++ 编译依赖**：运行时仅依赖纯 JS 包 `commander` 与 `@clack/prompts`，无需 `node-gyp` / `gcc` 编译。

---

## 快速开始

### 方式一：零前置引导安装（推荐，裸机无需预先安装 Node.js）

`scripts/bootstrap.sh` 自动检测 `node`（要求 `>= 18`）：若缺失或版本过低，默认通过国内镜像（`NVM_SOURCE=https://gitee.com/mirrors/nvm.git`、`NVM_NODEJS_ORG_MIRROR=https://npmmirror.com/mirrors/node`）安装 `nvm` 与 Node.js LTS，配置 `https://registry.npmmirror.com` 并全局安装 `ant-eyes`（针对 CentOS 7 `glibc 2.17 < 2.28` 会自动提示并选用 `unofficial-builds.nodejs.org` 的 `glibc-217` 兼容构建）：

```bash
bash scripts/bootstrap.sh --online
# 先预览拟执行步骤（不改动系统）
bash scripts/bootstrap.sh --dry-run
```

### 方式二：已有 Node.js >= 18 环境直接安装

```bash
npm install -g ant-eyes --registry=https://registry.npmmirror.com
ant-eyes --version
```

### 方式三：离线服务器全量包构建与导入

在联网构建机（需 Docker）生成包含 `bootstrap.sh`、`runtime/`（`nvm` + 目标架构 Node + `ant-eyes.tgz` + 离线 npm 缓存）与 `offline-repo/`（完整依赖树 `repodata/` 或 `Packages.gz`）的离线压缩包：

```bash
# 1. 构建离线包（支持 ubuntu22 | rocky8 | centos7 | kylin10，x86_64 | aarch64）
bash scripts/build-offline-bundle.sh --distro ubuntu22 --arch x86_64

# 2. 拷贝到离线服务器解压并一键导入（零外网安装运行时并注册 /opt/ant-eyes/offline-repo）
tar -xzf dist-offline/ant-eyes-offline-ubuntu22-x86_64.tar.gz
sudo bash ant-eyes-offline-ubuntu22-x86_64/bootstrap.sh --offline ./ant-eyes-offline-ubuntu22-x86_64
```

### 进入交互向导与故障剧本

```bash
ant-eyes                 # 进入交互式主面板（含系统速览条与 5 大模块入口）
ant-eyes guide           # 交互选择 5 大应急故障排查剧本
ant-eyes guide port-unreachable --json
```

内置 5 大应急排障剧本 (`guide`):
`port-unreachable`（服务/端口连不上）、`high-cpu-load`（CPU/负载飙高）、`disk-io-full`（磁盘满/IO 卡顿）、`security-incident`（怀疑扫描/攻击/挖矿）、`middleware-unreachable`（刚装完中间件外部连不上）。

---

## 五大模块命令一览

| 模块 | 命令 | 模式 | 说明 |
|---|---|---|---|
| **系统基础** | `ant-eyes sys status` | 只读 | CPU / 内存 / Swap / 磁盘 / inode / 负载 / Top 进程 / 异常服务体检 |
| | `ant-eyes sys cron` | 修改 | 查看、按预设模板添加、按编号删除 `crontab`（5 字段校验） |
| | `ant-eyes sys time` | 修改 | 查看时区与 NTP/Chrony 同步状态、切时区、触发 `makestep`/`ntpdate` |
| | `ant-eyes sys disk` | 修改 | 块设备与挂载清单、过滤系统盘后的安全格式化与 UUID 挂载 |
| | `ant-eyes sys repo` | 修改 | 软件源体检、切换阿里云/清华源（含 C7 Vault+EPEL）、挂载/回滚离线源 |
| **网络运维** | `ant-eyes net info` | 只读 | 网卡状态 / IP / MAC / MTU / 速率 / 丢包错包、路由表与 DNS |
| | `ant-eyes net arp` | 只读 | ARP / 邻居表解析、`FAILED` 与共享异常 MAC 告警 |
| | `ant-eyes net ports` | 只读 | 监听端口与 PID 映射、敏感端口公网暴露风险、TCP 状态与对端 Top 10 |
| | `ant-eyes net probe [target]` | 只读 | DNS / ICMP Ping / TCP 端口 / HTTP+TLS 证书 / 路由追踪一站式探测 |
| **网络安全** | `ant-eyes sec fw` | 修改 | 防火墙状态总览（`firewalld`/`ufw`/`iptables` 兜底）与端口开关 |
| | `ant-eyes sec rich` | 修改 | 富规则管理（源 IP 允许/拒绝、端口转发、限速、自定义规则、按号删除） |
| | `ant-eyes sec whitelist` | 修改 | 按端口配置源 IP 白名单（SSH 防锁死）及 `ban`/`unban` 快捷封禁 |
| | `ant-eyes sec acl` | 修改 | `firewalld ipset`、`hosts.allow`/`hosts.deny` 与 POSIX `getfacl`/`setfacl` |
| | `ant-eyes sec cert` | 修改 | 本机 SSL 证书到期扫描（`<30d WARN` / `<7d CRIT`）与 Certbot 管理 |
| **中间件安装** | `ant-eyes install ls` | 只读 | 扫描 `/opt/ant-eyes/services/` 汇总已部署 Compose 实例状态与端口 |
| | `ant-eyes install manage <inst>` | 修改 | 对已部署实例执行 `up` / `down` / `restart` / `logs` |
| | `ant-eyes install <middleware>` | 修改 | 单机 Compose 部署 8 大中间件（支持 `--version`/`--port`/`--registry-prefix`/`--bind-host`/`--mem-limit`）：`redis`, `postgresql`, `mysql`, `mongodb`, `minio`, `rustfs`, `kafka`, `rabbitmq` |
| | `ant-eyes install docker \| nginx \| nvm \| python` | 修改 | 本机安装 Docker CE、零覆盖 Nginx、`nvm`+Node.js、Python 3+国内 pip 源 |
| **运维排错** | `ant-eyes ops traffic` | 只读 | 实时网卡速率/PPS/错包丢包监控（`q` 退出，`--once` 单次）与外连 Top 8 |
| | `ant-eyes ops nginx-log` | 只读 | 零侵入自动发现 Nginx 日志，流式分析 6 类风控命中与慢请求 Top 10 |
| | `ant-eyes ops io` | 只读/可选压测 | `D` 状态进程、磁盘 `await`/`%util`、进程 IO Top 10、幽灵已删大文件及 `smart`/`fio` |
| | `ant-eyes ops audit` | 只读 | SSH 成功/爆破 Top IP、`sudo` 提权与敏感账户文件近 7 天变更审计 |
| | `ant-eyes ops threat` | 严格只读 | 异常进程、挖矿特征、矿池外连、可疑 `crontab`/`ld.so.preload`/SUID 排查 |

---

## 全局参数

- `--json`：输出结构化 JSON（便于审计存档与脚本解析）
- `--dry-run`：演练模式，仅预览拟执行命令与配置文件内容，不改动系统
- `-y, --yes`：跳过非高危操作的交互确认（高危 SSH 防锁死与系统盘保护仍强制生效）
- `--auto-install`：缺少外部依赖命令且软件源可用时自动按需安装
- `--no-color`：关闭终端 ANSI 颜色输出（亦自动识别 `NO_COLOR` 环境变量）

---

## 四级缺失依赖自动解析 (`core/deps.ts`)

当某项排查或管理操作依赖外部二进制（如 `iostat`、`traceroute`、`getfacl`、`smartctl`、`fio`、`lsof`、`chronyc`）时，引擎按以下 4 级顺序处理：

1. **L1 优先内置直读**：能通过 `/proc`、`/sys` 或 Node.js 原生 API 完成的能力直接产出数据，不强依赖外部工具。
2. **L2 探测现有软件源 → 按需安装**：检测 `dnf`/`yum`/`apt`（含已注册离线源）健康后，经确认或 `--auto-install` 安装对应系统包。
3. **L3 软件源失效但外网可达 → 切换国内源后安装**：自动备份原配置，按发行版切换阿里云 / 清华镜像源（CentOS 7 自动切 Vault + EPEL）并刷新缓存后安装。
4. **L4 完全无外网 → 引导离线本地源与降级兜底**：提示通过 `ant-eyes sys repo --load-offline <dir>` 加载离线包，同时尽可能保留 `/proc`/`/sys` 只读降级结果。

---

## v2 / v3 → v4 命令迁移对照

执行旧命令时 `ant-eyes` 会自动输出迁移提示并正常退出（`exit 0`）：

| 旧版 v2 / v3 命令 | v4 推荐命令 |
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

## 支持发行版矩阵

| 发行版 | 包管理器 | 默认镜像 / 兼容说明 |
|---|---|---|
| **CentOS 7 / 8+**（含 Rocky / AlmaLinux） | `yum` / `dnf` | CentOS 7 自动切 Vault + EPEL；`bootstrap.sh` 自动检测 `glibc 2.17 < 2.28` 并引导兼容 Node 构建 |
| **Ubuntu 18–24**（含 Debian 10–12） | `apt-get` | 自动匹配发行版代号切换阿里云 / 清华源；`ufw` / `ip -j` 原生适配 |
| **麒麟 Kylin V10** | `dnf` / `yum` | 内置 `kylin-ant-eyes.repo` 镜像模板与 `firewalld` 适配 |
| **统信 UOS** | `apt-get` / `dnf` | 自动识别 RPM/DEB 变体并生成对应 `uos-ant-eyes` 镜像源 |

## 开源协议

[MIT](./LICENSE)
