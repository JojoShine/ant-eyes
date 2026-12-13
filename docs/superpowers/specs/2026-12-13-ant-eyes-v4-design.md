# ant-eyes v4 架构与产品设计规格（Design Spec）

> **版本目标**：`ant-eyes@4.0.0`（升级现有 npm 包 `ant-eyes`）  
> **创建日期**：2026-12-13  
> **目标环境**：Linux 服务器本机运行（CentOS 7/8+、Ubuntu 18–24、麒麟 Kylin V10、统信 UOS），Node.js >= 18

---

## 1. 背景、定位与设计红线

### 1.1 核心定位
面向**不方便接入 AI 的 Linux 服务器现场**，提供一套克制、直观、带清晰排障指引的纯命令行运维与单机中间件部署工具。既支持新手无参进入交互向导一步步操作，也支持熟手直接敲子命令并输出结构化表格或 JSON。

### 1.2 反“重型面板”设计红线（严禁逾越）
1. **零常驻、零端口**：绝不启动后台常驻守护进程，绝不监听任何 Web 或管理端口，用完退出即释放全部资源。
2. **零私有状态库**：不维护自有数据库；所有操作直接读写 Linux 原生配置或标准透明的 `docker-compose.yml`，卸载 `ant-eyes` 后已配置规则与已部署中间件照常运行。
3. **不接管业务站点配置**：Nginx 仅覆盖本机安装、日志自动发现与只读风控解析、SSL 证书管理，绝不改写或覆盖宿主机现有业务 `server` 块和路由。
4. **写操作全透明可审计**：所有修改系统的操作必须先展示拟执行的底层原生命令或生成的 `docker-compose.yml` 摘要，经二次确认后执行，并原生支持 `--dry-run`。

---

## 2. 整体交互体验、命令体系与操作指南

### 2.1 双入口同源设计
所有交互菜单、命令行帮助（`--help`）与场景排障剧本（`guide`）统一由单一命令注册表 `src/registry.ts` 生成，彻底消除初版脚本与帮助文档漂移的问题。

- **交互式主面板**（无参数运行 `ant-eyes`）：
  - **顶部实时速览条**：主机名、OS/内核、主网卡 IP、CPU/内存/磁盘状态灯（`OK`/`WARN`/`CRIT`）、当前权限（`root` / `普通用户`）。
  - **5 个顶级入口**（上下键选择、数字快捷键、`Esc` 返回上级）：
    1. `系统基础 (sys)` — 服务器占用体检、定时任务、时间同步、磁盘管理
    2. `网络运维 (net)` — 网卡/IP/路由/ARP、连通性与寻址、端口占用
    3. `网络安全 (sec)` — 防火墙状态/规则/富规则、白名单、ACL、SSL 证书
    4. `中间件安装 (install)` — Docker/Nginx 本机安装、8 大 Compose 中间件（选版本）、运行环境
    5. `运维排错 (ops)` — 实时流量、Nginx 日志风控、IO 阻塞、访问溯源、异常/挖矿检测
  - 附加快捷入口：`故障场景速查向导 (guide)`。

### 2.2 完整命令树

| 命令 | 属性 | 说明 |
|---|---|---|
| `ant-eyes` | 交互 | 进入主导航面板 |
| `ant-eyes guide [scene]` | 只读/交互 | 按故障症状提供 2–3 步标准排查路径，可回车串联执行 |
| `ant-eyes sys status` | 只读 | CPU/内存/Swap/磁盘/inode/负载/Top进程/异常服务体检 |
| `ant-eyes sys cron` | 读写 | 查看、按模板添加、删除 crontab（含表达式校验） |
| `ant-eyes sys time` | 读写 | 查看时区与 NTP/Chrony 同步状态、切时区、手动同步 |
| `ant-eyes sys disk` | 读写 | 块设备与挂载清单、安全向导式格式化与 UUID 挂载 |
| `ant-eyes sys repo` | 读写 | 软件源体检、自动切换国内可用源、挂载离线本地仓库源与备份恢复 |
| `ant-eyes net info` | 只读 | 网卡状态/IP/MAC/MTU/速率/丢包错包、DNS 与路由表 |
| `ant-eyes net arp` | 只读 | ARP/邻居表（IP/MAC/网卡/状态及异常标记） |
| `ant-eyes net ports` | 只读 | 监听端口与 PID 映射、暴露风险标注、TCP 状态与对端 Top IP |
| `ant-eyes net probe [target]` | 只读 | DNS/ICMP/TCP端口/HTTP+TLS/路由追踪一站式连通与寻址测试 |
| `ant-eyes sec fw` | 读写 | 防火墙状态总览（firewalld/ufw/iptables兜底）、端口开关 |
| `ant-eyes sec rich` | 读写 | 富规则管理（源IP/CIDR控制、端口转发、限速、自定义规则） |
| `ant-eyes sec whitelist` | 读写 | 按端口维护来源 IP/CIDR 白名单，以及恶意 IP 快捷封禁/解封 |
| `ant-eyes sec acl` | 读写 | 网络分组 ACL（ipset / hosts.allow&deny）与文件 POSIX ACL（getfacl/setfacl） |
| `ant-eyes sec cert` | 读写 | 本机 SSL 证书到期巡检、Certbot 安装/签发/续期 |
| `ant-eyes install` | 交互 | 进入中间件与运行环境安装向导 |
| `ant-eyes install <name> [--version <ver>]` | 读写 | 安装指定中间件（支持选版本与镜像前缀） |
| `ant-eyes install ls` | 只读 | 列出由标准目录部署的 Compose 中间件状态与端口 |
| `ant-eyes install manage <instance>` | 读写 | 对已安装实例执行启动/停止/重启/查看日志 |
| `ant-eyes ops traffic` | 只读 | 实时网卡收发速率刷新（`q` 退出）+ 活跃外连 Top IP/进程 |
| `ant-eyes ops nginx-log [--file <path>]` | 只读 | 自动发现并流式解析 Nginx 日志，输出基础规则风控研判 |
| `ant-eyes ops io` | 只读/可选压测 | IO 阻塞定位（D状态进程、磁盘 await/util、高 IO 进程、幽灵删除文件）+ SMART/fio |
| `ant-eyes ops audit` | 只读 | SSH 成功/失败登录、爆破来源 Top IP、sudo 提权与账号密钥变更溯源 |
| `ant-eyes ops threat` | 严格只读 | 异常进程、挖矿特征、隐藏执行与持久化后门基础排查 |

### 2.3 全局选项与旧命令迁移提示
- **全局选项**：
  - `--json`：所有只读命令输出稳定结构的 JSON（便于存档、上报或管道处理）。
  - `--dry-run`：所有写操作仅展示拟执行命令或生成文件内容，不落盘、不改动系统。
  - `-y, --yes`：跳过非高危的交互确认（高危防锁死校验仍强制生效）。
  - `--auto-install`：排查命令缺失且系统源可用时，允许自动按需安装缺失的依赖工具包。
  - `--no-color`：关闭颜色输出（同时尊重 `NO_COLOR` 环境变量与非 TTY 自动降级纯文本）。
- **旧版 v2/v3 命令提示**（不背沉重旧脚本包袱，但给出零困惑提示）：
  - `check --system` → 提示改用 `ant-eyes sys status`
  - `check --network` → 提示改用 `ant-eyes net info` / `ant-eyes net ports`
  - `check --security` → 提示改用 `ant-eyes ops audit` / `ant-eyes ops threat`
  - `check --firewall` / `manage firewall` → 提示改用 `ant-eyes sec fw`
  - `manage cron|time|disk|performance` → 提示对应 `sys cron|time|disk` 或 `ops io`
  - `certbot` / `renew-cert` / `manage-cert` → 提示改用 `ant-eyes sec cert`

### 2.4 直观操作指南与终端排版规范
1. **人话副标题 + 读写标签**：交互菜单每项附中文用途说明与 `[只读]` / `[修改]` 徽标。
2. **每屏自带「诊断结论 + 下一步建议」**：任何巡检或排查结果底部均输出风险摘要条（`OK` / `WARN` / `CRIT`）与可执行下一步命令（例如发现暴力破解 IP 时直接给出 `ant-eyes sec whitelist ban <IP>`，并在交互模式下支持回车跳转）。
3. **内置 5 大应急排障剧本 (`ant-eyes guide`)**：
   - 场景 1：「服务/端口连不上」→ `net ports` → `sec fw` → `net probe`
   - 场景 2：「CPU 或负载飙高」→ `sys status` → `ops threat` → `ops traffic`
   - 场景 3：「磁盘满或 IO 卡顿」→ `sys status`（含 inode）→ `ops io`（含幽灵已删除文件）
   - 场景 4：「怀疑被扫描/攻击/挖矿」→ `ops threat` → `ops audit` → `ops nginx-log`
   - 场景 5：「刚装完中间件外部连不上」→ `install ls` → `net ports` → `sec fw`
4. **中文宽字符对齐与窄屏自适应**：自研轻量表格渲染器准确计算中文双宽字符宽度；终端宽度 < 100 列时自动折叠次要列，杜绝堡垒机断行错位。

---

## 3. 五大业务模块详细规格

### 3.1 模块一：系统基础 (`src/modules/sys/`)
- **`sys status`**：
  - 采集来源：`/etc/os-release`、`os.cpus()`、`/proc/stat`（两次短间隔采样计算 user/sys/iowait/idle）、`/proc/meminfo`、`/proc/loadavg`、`df -P -B1` 与 `df -P -i`（容量与 inode）、`ps -eo pid,user,%cpu,%mem,stat,comm --sort=-%cpu`、`systemctl --failed --no-legend`。
  - 默认告警阈值：CPU/内存/磁盘/inode 使用率 `>= 80%` 为 `WARN`，`>= 90%` 为 `CRIT`；1m 负载超过逻辑核数 1.5 倍为 `WARN`、2.5 倍为 `CRIT`。
- **`sys cron`**：
  - 读取 `crontab -l` 表格化展示（编号、周期表达式、人话周期解释、执行命令）；
  - 新增支持 5 个常用预设（每小时/每天凌晨2点/每周日/每月1日/自定义）+ 5 字段合法性校验；删除按编号预览后重写。
- **`sys time`**：
  - 优先读 `timedatectl` + `chronyc tracking`（兜底 `ntpq -p`）；
  - 支持切换时区（常用 `Asia/Shanghai` / `UTC`）与立即触发 `chronyc makestep` 或 `ntpdate`。
- **`sys disk`**：
  - 只读列出 `lsblk -J -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT,UUID,MODEL`（老版本无 `-J` 时降级解析 `-P` 键值对）及 `df -hT`。
  - 格式化/挂载向导硬约束：自动剔除包含 `/`、`/boot`、`/boot/efi`、`[SWAP]` 的磁盘及已挂载分区；写 `/etc/fstab` 前强制备份到 `/etc/fstab.ant-eyes.bak.<YYYYMMDDHHMMSS>`；一律按 `UUID=...` 写入并执行 `mount -a` 验证。
- **`sys repo`（软件源管理与离线源挂载）**：
  - 体检当前系统包管理源（`yum`/`dnf`/`apt`）连通性与元数据可用性；
  - 源失效时（如 CentOS 7 官方源下线、默认源超时），自动备份原有 repo 配置后按发行版加载国内可用镜像源（阿里云 / 清华等，含 CentOS 7 vault + EPEL、Ubuntu、Kylin V10 / UOS 适配）；
  - 支持导入并注册本地离线软件仓库源（`file:///opt/ant-eyes/offline-repo`，兼容 RPM `repodata` 与 DEB `Packages.gz`），以及一键回滚到备份源。

### 3.2 模块二：网络运维 (`src/modules/net/`)
- **`net info`**：
  - 网卡表：优先解析 `ip -j addr` + `ip -j -s link`（无 `-j` 的老版 `iproute2` 如 CentOS 7 降级解析标准文本输出），结合 `/sys/class/net/<dev>/speed` 与 `operstate`；列明网卡名、状态、IPv4/IPv6、MAC、MTU、速率、RX/TX 丢包与错包（错包/丢包 > 0 高亮 `WARN`）。
  - 路由表：`ip route show` 结构化列明目标网段、网关、出接口、协议/优先级。
  - DNS：解析 `/etc/resolv.conf` 中的 `nameserver` 与 `search`。
- **`net arp`**：
  - 解析 `ip neigh show`：列明 IP、MAC、网卡、状态（`REACHABLE`/`STALE`/`DELAY`/`FAILED`/`INCOMPLETE`）；自动标记 `FAILED` 条目及同一网段内不同 IP 共享异常 MAC 的提示。
- **`net ports`**：
  - 解析 `ss -tulnp`（兜底 `netstat -tulnp`）：协议、绑定地址、端口、PID/进程名；对常见敏感端口（`3306/5432/6379/27017/9000/9092/5672/15672`）监听在 `0.0.0.0` 或 `::` 时标 `WARN` 并提示可用 `sec whitelist` 收敛。
  - TCP 状态分布：解析 `ss -tan` 统计 `ESTABLISHED`、`TIME_WAIT`、`CLOSE_WAIT`、`SYN-RECV` 等计数（`CLOSE_WAIT > 100` 或 `SYN-RECV > 200` 触发 `WARN`）及对端 IP 连接数 Top 10。
- **`net probe [target]`**：
  - 支持目标格式：`域名`、`IP`、`host:port`、`http(s)://...`。
  - 内置 5 项探测（可全跑或单选）：
    1. **DNS 解析**：Node `dns.promises`（支持 `--dns <server>` 对比解析结果与耗时）；
    2. **ICMP Ping**：`ping -c 4 -W 2` 解析丢包率与 min/avg/max RTT；
    3. **TCP 端口拨测**：纯 Node `net.createConnection`（不依赖外部 `nc`/`telnet`），明确区分连通（含耗时）、连接被拒绝（`ECONNREFUSED`）、超时（疑似防火墙丢包）；
    4. **HTTP/HTTPS 探测**：纯 Node `http`/`https` + `tls` 探测状态码、重定向、首包耗时、TLS 证书签发方与剩余有效期；
    5. **路由寻址追踪**：优先 `traceroute -n -m 20`，缺工具时降级 `tracepath -n`，两者皆缺时给出安装建议而不报错退出。

### 3.3 模块三：网络安全 (`src/modules/sec/`)
- **防火墙后端自动探测**：按顺序检测 `firewalld`（active）→ `ufw`（active）→ 只读展示 `iptables -S` / `nft list ruleset`。
- **`sec fw`**：
  - 状态面板：引擎类型、运行态、默认 Zone/策略、开放端口清单、放行服务、活动 Rich 规则数、SELinux (`getenforce`) / AppArmor 状态。
  - 基础端口管理：放行/关闭单端口或端口段（`80` / `8000-8010`）、协议（`tcp`/`udp`）、生效范围（永久+即时 / 仅临时），执行后自动 `reload` 并回显最新开放列表。
- **`sec rich`**：
  - 向导支持 4 类常用富规则 + 手动自定义规则 + 按编号删除：
    1. 指定源 IP / CIDR 允许或拒绝访问指定端口；
    2. 端口转发（将外部端口转发至本机另一端口或目标 IP:端口）；
    3. 连接速率限制（如 `limit value="10/m"` 防暴力连接）；
    4. 自定义原始富规则字符串（校验无非法 shell 字符）。
  - 后端差异明确处理：`firewalld` 完整支持全部 4 类；`ufw` 自动映射「源 IP/CIDR 允许或拒绝」与「SSH/端口限速（`ufw limit`）」，对不支持的复杂端口转发给出清晰提示与底层等效说明。
- **`sec whitelist`**：
  - **端口白名单向导**：选择目标端口（如 `22`/`5432`/`6379`）与允许的来源 IP/CIDR 列表，自动生成对应白名单规则并提示移除该端口对全网的宽松放行。
  - **恶意 IP 快捷封禁/解封**：`ant-eyes sec whitelist ban <ip>` / `unban <ip>`（firewalld 走 `rich-rule reject/drop`，ufw 走 `ufw insert 1 deny from <ip>`）。
  - **SSH 防锁死硬护栏**：当变更影响当前 SSH 端口（自动读取 `sshd_config` / `$SSH_CONNECTION` 本地端口）或收紧默认策略时，解析 `$SSH_CONNECTION` 首字段获取当前操作者源 IP，强制先确认该管理 IP 已在放行列表内；若检测到会导致当前会话断连则拒绝执行并给出安全操作步骤。
- **`sec acl`**：
  - **子项 A：网络分组 ACL**：
    - `firewalld ipset` 管理（列出 ipset、创建/添加/移除 IP/CIDR、将 ipset 绑定到允许/拒绝策略）；
    - TCP Wrappers（`/etc/hosts.allow` 与 `/etc/hosts.deny` 结构化查看、按服务+网段添加/删除，修改前自动备份）。
  - **子项 B：文件系统 POSIX ACL**：
    - 封装 `getfacl`（表格化展示所有者、组及扩展 user/group/mask ACL 条目）与 `setfacl`（授予/修改/撤销指定用户或组对目录或文件的 `rwx` 权限，递归 `-R` 需二次确认；缺 `acl` 工具包时明确提示安装命令）。
- **`sec cert`**：
  - **证书到期巡检**：扫描 `/etc/letsencrypt/live/*/*.pem`、Nginx 配置引用的 `ssl_certificate` 路径及用户自定义路径，通过 `openssl x509` 解析域名、签发者、到期时间与剩余天数（`< 30天 WARN`、`< 7天 CRIT`）。
  - **Certbot 管理**：安装 Certbot、申请新证书（standalone / webroot / nginx）、手动续期与检查自动续期定时任务。

### 3.4 模块四：中间件与运行环境 (`src/modules/install/`)
- **统一目录与零锁定规范**：
  - 所有 Docker Compose 中间件默认安装到 `/opt/ant-eyes/services/<name>-<port>/`（允许用户交互或 `--dir` 自定义）。
  - 目录内容严格透明标准：
    - `docker-compose.yml`（标准 Compose v2 语法，含内存上限 `mem_limit`、容器日志上限 `max-size: 20m`/`max-file: 3`、`restart: unless-stopped`、`healthcheck`）
    - `.env`（强制 `0600` 权限，存放版本、端口、自动生成的 20 位高强度随机密码、镜像前缀）
    - `data/`、`conf/`（持久化挂载目录）
    - `README.txt`（连接地址、账号密码位置提示、手工 `docker compose` 启停/日志/升级/卸载命令）
- **本机原生安装（2 个）**：
  1. **`docker`**：检测发行版，支持指定版本号或默认稳定版，配置国内镜像源与 Docker CE 仓库，安装 `docker-ce` + `docker-compose-plugin`，引导写入 `/etc/docker/daemon.json`（可选国内 registry mirror、默认日志上限、`live-restore: true`）并启动服务。
  2. **`nginx`**：检测发行版，支持选择「系统源稳定版」或「Nginx 官方源指定主次版本（如 `1.24` / `1.26`）」，检查 80/443 端口冲突，绝不覆盖已有业务配置，安装后执行 `nginx -t` 并输出版本与主配置路径。
- **Docker Compose 单机标准化部署（8 个，全部支持选版本 + 可选自定义镜像仓库前缀）**：

| 中间件 | 默认镜像 | 推荐版本（亦支持手输任意 tag） | 默认端口 | 关键配置与安全默认 |
|---|---|---|---|---|
| `redis` | `redis` | `7.4-alpine`, `7.2-alpine`, `6.2-alpine` | `6379` | 自动生成强密码 `requirepass`、开启 AOF、默认绑定 `127.0.0.1`（可选 `0.0.0.0`） |
| `postgresql` | `postgres` | `16-alpine`, `15-alpine`, `14-alpine` | `5432` | 独立 `data/` 卷、强密码、UTF8 初始化、`pg_isready` 健康检查 |
| `mysql` | `mysql` | `8.4`, `8.0`, `5.7` | `3306` | UTF8MB4 `my.cnf`、强 root 密码与可选业务库、`mysqladmin ping` 健康检查 |
| `mongodb` | `mongo` | `8.0`, `7.0`, `6.0` | `27017` | 强制开启鉴权（root 账号与强密码）、独立数据卷 |
| `minio` | `minio/minio` | `RELEASE.2025-02-28T09-55-16Z`, `latest` | `9000` / `9001` | S3 API + Console 分离端口、强 root 凭证、数据卷 |
| `rustfs` | `rustfs/rustfs` | `latest`, 手输具体 release tag | `9000` / `9001` | S3 API + Console 端口、凭证配置、数据卷 |
| `kafka` | `apache/kafka` | `3.9.0`, `3.8.1`, `3.7.2` | `9092` | KRaft 单机模式（免 ZooKeeper）、自动生成 `CLUSTER_ID`、可配对外 `ADVERTISED_HOST` |
| `rabbitmq` | `rabbitmq` | `4.0-management-alpine`, `3.13-management-alpine` | `5672` / `15672` | 可选带 Management 控制台、自定义管理员强密码、持久化卷 |

- **安装统一向导流程**：前置检查（Docker/Compose 就绪、端口未冲突、磁盘余量充足）→ 选版本 → 填端口/目录/绑定地址/内存上限 → **可选填镜像仓库前缀**（例如 `registry-vpc.cn-hangzhou.aliyuncs.com/my-ns` 以规避国内 Docker Hub 慢）→ 预览 `docker-compose.yml` → 确认拉起并轮询健康状态（最多 60s）→ 输出连接串与下一步提示。
- **实例查看与管理**：`ant-eyes install ls` 扫描标准部署目录汇总实例名、镜像版本、端口、目录与容器运行态；`ant-eyes install manage <instance>` 提供 `up`/`down`/`restart`/`logs -f`。
- **运行环境子分组（保留）**：
  - `nvm`：**默认作为导入/引导安装基础能力**（详见 4.4 节 `bootstrap.sh`），裸机导入 `ant-eyes` 时若缺少 Node.js >= 18 会默认通过 `nvm` 补齐；同时保留 `ant-eyes install nvm` 供后续切换多版本 Node 与国内镜像配置；
  - `python`：检测并安装指定版本 Python 3（包管理器或源码/pyenv 选项）并支持一键配置国内 pip 源。

### 3.5 模块五：运维排错与异常检测 (`src/modules/ops/`)
- **`ops traffic`（实时流量）**：
  - 周期（默认 1s）读取 `/proc/net/dev`，计算并局部刷新每张活动网卡的 RX/TX 实时速率（B/s、KB/s、MB/s）、PPS 包速率与错包/丢包增量，按 `q` 干净退出；
  - 底部同屏展示当前 `ESTABLISHED` 外部对端 IP 连接数 Top 8 及对应本地监听端口/进程，快速定位突发带宽来源。
- **`ops nginx-log`（Nginx 日志发现与规则风控）**：
  - **零侵入自动发现**：依次尝试 `nginx -T` 提取 `access_log` 路径、检查运行中 Nginx 进程的 `/proc/<pid>/fd`、扫描常见目录（`/var/log/nginx/`、`/usr/local/nginx/logs/`），交互列表供用户选择，也支持 `--file <path>` 与 `--lines <N>`（默认尾部 50,000 行流式读取，内存占用恒定）。
  - **格式兼容**：内置标准 `combined` 解析器与通用正则降级解析器（兼容海安类精简格式或自定义末尾带 `rt=/upstream=` 字段的日志）。
  - **统计与内置 6 类风控规则**（纯函数规则引擎，支持可调阈值）：
    1. **高频突发访问**：单 IP 在采样窗口内请求占比异常或短时 QPS 过高；
    2. **目录/路径爆破扫描**：单 IP 触发 `404/403` 次数超过阈值（默认 >= 30 次）；
    3. **SQL 注入特征**：URI/Query 命中 `union select`、`sleep(`、`benchmark(`、`or 1=1`、`'--` 等典型模式；
    4. **XSS 特征**：命中 `<script`、`onerror=`、`javascript:`、`alert(` 等模式；
    5. **路径穿越与敏感探测**：命中 `../`、`%2e%2e`、`/etc/passwd`、`/.env`、`/.git`、`/wp-login.php`、`/actuator`、`/phpmyadmin`；
    6. **异常扫描器 UA & 5xx 聚集**：命中 `sqlmap`、`nikto`、`nmap`、`masscan`、`dirbuster`、`zgrab` 等扫描器 UA，或单一 URI 的 `5xx` 响应突增。
  - 输出：总览统计 + 状态码分布 + Top IP / Top URI / 慢请求 Top 10 + **风控命中告警表（规则、命中次数、来源 IP、脱敏/原始样本）+ 可复制封禁命令**。
- **`ops io`（IO 阻塞点排查 + 性能体检）**：
  - **阻塞点定位（默认只读模式，零业务干扰）**：
    1. `D` 状态（不可中断睡眠）进程清单：遍历 `/proc/<pid>/stat` + `wchan` 定位卡在磁盘/NFS 的具体进程与阻塞函数；
    2. 磁盘延迟与负载：优先调用 `iostat -xz 1 2` 解析 `await`、`%util`、`rMB/s`、`wMB/s`；未安装 `sysstat` 时自动读取 `/proc/diskstats` 间隔 1 秒差值计算读写吞吐与 IO 占比；
    3. 高 IO 读写进程 Top 10：间隔 1 秒读取 `/proc/<pid>/io` 计算进程级 `read_bytes/s` 与 `write_bytes/s`（不依赖 `iotop`）；
    4. 幽灵已删除大文件检查：扫描 `/proc/<pid>/fd` 中指向 `(deleted)` 且体积 >= 50MB 的句柄，直接指出对应 PID、文件名与占用空间。
  - **保留硬件/基准子项**（需显式进入子菜单）：SMART 磁盘健康检查（`smartctl`）与 `fio` 磁盘基准压测（执行前明确警告可能影响业务 IO 并要求二次确认）。
- **`ops audit`（系统访问日志与溯源）**：
  - 自动探测认证日志源：`/var/log/secure`（CentOS/Kylin/UOS）→ `/var/log/auth.log`（Ubuntu）→ `journalctl -u sshd -u ssh -n 5000` 兜底，配合 `last -n 20`、`lastb -n 50`。
  - 输出：近期成功登录表（时间、用户、来源 IP、认证方式）、SSH 暴力破解来源 IP Top 10 与高频被撞用户名、近期 `sudo` 提权命令汇总、高敏感账户文件（`/etc/passwd`、`/etc/shadow`、`/etc/sudoers`、`~/.ssh/authorized_keys`）最近修改时间与异常新增账号提示。
- **`ops threat`（挖矿与异常程序基础检测，严格只读）**：
  - 绝不自动 `kill` 进程或删除文件，只做多维度证据汇总与分级（`HIGH` / `MEDIUM` / `INFO`）：
    1. **可疑进程行为**：单核 CPU 持续 > 80% 的非白名单进程；`/proc/<pid>/exe` 指向 `(deleted)`；执行路径位于 `/tmp`、`/dev/shm`、`/var/tmp`；进程名带 `[...]` 伪装内核线程但 `PPID != 2`。
    2. **挖矿特征与异常外连**：命令行匹配已知矿机特征词（`xmrig`、`minerd`、`cpuminer`、`kdevtmpfsi`、`kinsing`、`stratum+tcp`、`--donate-level`、`--coin`）；结合 `ss -tunp` 检查连接常见矿池端口（`3333/4444/5555/7777/14444/33333`）的进程。
    3. **持久化后门巡检**：检查系统及用户 `crontab`（匹配 `curl|sh`、`wget|bash`、`base64 -d`、隐藏执行路径）、近期修改的 `/etc/systemd/system/*.service`、`/etc/ld.so.preload` 非空内容、root 及普通用户的 `authorized_keys` 异常条目、近期变动的异常 SUID 文件。
  - 每条告警附带 PID、进程完整命令行、可执行文件路径、外连地址及**建议人工核验/止损命令**（如 `ss -tunp | grep <pid>`、`kill -STOP <pid>` 冻结排查等）。

---

## 4. 底层技术架构、核心接口与安全护栏

### 4.1 技术栈与依赖约束
- **运行时**：Node.js >= 18（ESM），TypeScript 5.x，构建工具 `tsup`（产出单文件/精简 `dist/cli.js`）。
- **运行时依赖严格精简**（零原生 C++ 编译依赖，禁止 `node-gyp`）：
  - `commander`：CLI 命令解析与帮助
  - `@clack/prompts`：流式终端交互选择、确认、输入框、进度 Spinner
- **开发测试依赖**：`typescript`、`tsup`、`vitest`、`@types/node`。

### 4.2 代码目录结构
```text
src/
├── cli.ts                      # 入口、全局选项解析、旧命令迁移提示、未捕获异常兜底
├── registry.ts                 # 统一命令与菜单元数据注册表（交互面板 / CLI / guide 同源）
├── interactive.ts              # 顶层主面板、顶部状态条、多级菜单与 Esc 返回调度
├── core/
│   ├── types.ts                # 核心接口（Finding, ModuleResult, PlatformInfo, ExecOptions 等）
│   ├── exec.ts                 # 安全执行器（execFile 参数数组、超时、流式输出、dry-run 拦截）
│   ├── platform.ts             # OS 发行版、包管理器、防火墙引擎、认证日志路径、权限探测
│   ├── deps.ts                 # 四级依赖解析与按需装包引擎（源探测 → 按需装包 → 切国内源 → 离线本地源）
│   ├── guard.ts                # 输入校验器、root 检查、SSH 防自锁、文件备份、二次确认
│   └── ui.ts                   # 宽字符表格、进度条、状态徽标、风险汇总与下一步指引、JSON 输出
├── modules/
│   ├── sys/                    # status(collector/parser/render), cron, time, disk, repo
│   ├── net/                    # info, arp, ports, probe
│   ├── sec/                    # fw(firewalld/ufw 适配), rich, whitelist, acl, cert
│   ├── install/
│   │   ├── common.ts           # 目录管理、强密码生成、端口冲突检查、健康轮询、ls/manage
│   │   ├── native/             # docker, nginx, nvm, python
│   │   └── compose/            # Compose 引擎 + 8 个参数化服务模板
│   └── ops/                    # traffic, nginx-log(parser+rules), io, audit, threat(rules)
├── guide/
│   └── scenarios.ts            # 5 大故障场景速查剧本定义与串联执行器
└── ../scripts/
    ├── bootstrap.sh            # 零前置引导安装脚本（默认自动检测/安装 nvm + Node LTS + ant-eyes，支持 --offline）
    └── build-offline-bundle.sh # 离线全量包构建脚本（打包 nvm + Node + ant-eyes.tgz + 完整系统依赖本地仓库源）
```

### 4.3 核心类型契约
- **统一诊断结果模型 (`ModuleResult<T>`)**：每个只读检查返回 `{ summary, data: T, findings: Finding[], nextSteps: NextStep[] }`，从而统一驱动终端渲染、风险高亮、下一步建议和 `--json` 输出。
- **统一安全执行器 (`runCommand`)**：
  - 禁止拼接 shell 字符串；全部走 `child_process.execFile(bin, args, { timeout })`（仅在极少数确实需要管道/脚本安装场景且参数严格白名单校验后显式标注）。
  - 当 `dryRun === true` 时，直接记录并输出拟执行的完整命令与目标文件变更摘要，返回模拟成功而不触发任何系统修改。
- **统一输入校验器 (`core/guard.ts`)**：严格校验 IPv4/IPv6、CIDR、端口号（1–65535）、端口范围、Docker 镜像前缀与 tag、服务实例名、cron 表达式与绝对路径，拒绝任何含控制字符或 shell 元字符的非法输入。

### 4.4 `nvm` 默认引导安装与完整离线包机制
为彻底解决“裸机没有 Node.js/npm 导致 npm 包根本装不上”以及“无外网服务器缺排查命令无法 `yum/apt install`”两大现场痛点，包内与发布产物默认内置以下双机制：

1. **零前置导入引导脚本 (`scripts/bootstrap.sh`)**：
   - 随 npm 包及 GitHub Release 一同分发，纯 POSIX/Bash 编写，不依赖预装 Node。
   - **在线模式**：检测当前 `node` 版本；若缺失或 `< 18`，默认通过国内镜像源安装 `nvm` → 安装匹配的 Node.js LTS（对 CentOS 7 `glibc 2.17` 场景自动检测并给出兼容构建处理/提示）→ 配置 npm 国内源 → 全局安装 `ant-eyes` 并校验 `ant-eyes --version`。
   - **离线模式（`--offline`）**：直接从解压目录加载预置的 `nvm` 源码归档、目标架构（`x86_64` / `aarch64`）Node.js 预编译二进制包与 `ant-eyes-<ver>.tgz`，全程零外网完成安装；同时自动将包内 `offline-repo/` 注册为系统本地软件源（`/opt/ant-eyes/offline-repo`）。
2. **完整离线仓库源包构建器 (`scripts/build-offline-bundle.sh`)**：
   - 在有网环境（如开发机 Docker 容器或 GitHub Actions）中按目标发行版与架构一键生成 `ant-eyes-offline-<distro>-<arch>.tar.gz`，内含：
     - `bootstrap.sh`（离线一键导入入口）
     - `runtime/`：`nvm` 归档 + Node.js 离线二进制包 + `ant-eyes` npm 离线 tarball（含打包产物，零二次拉依赖）
     - `offline-repo/`：**完整本地软件仓库源**（RPM 系含 `createrepo` 生成的 `repodata/`，DEB 系含 `Packages.gz`），预置全部排查与运维依赖及其完整依赖树：`sysstat`（`iostat`）、`traceroute`、`bind-utils`/`dnsutils`、`net-tools`、`iproute`/`iproute2`、`lsof`、`acl`（`getfacl`/`setfacl`）、`smartmontools`、`fio`、`chrony`、`openssl`、`curl`、`tar` 等。

---

## 5. 多发行版兼容矩阵、四级依赖装包与测试验收方案

### 5.1 缺失排查命令的四级依赖解析策略 (`core/deps.ts`)
当某项排查或管理功能需要外部命令（如 `iostat`、`traceroute`、`getfacl`、`smartctl`、`fio`、`lsof`、`chronyc`）但目标机未安装时，按严格顺序执行四级处理：
1. **L1 优先内置直读**：能由 `/proc`、`/sys` 或 Node 原生实现的（CPU/内存/实时流量/TCP拨测/HTTP+TLS/基础磁盘与进程 IO），不强依赖外部命令即可产出核心数据。
2. **L2 检测现有软件源 → 可用则按需安装**：若当前能力需外部命令，先探测本地仓库/系统源可用性（含已注册的本地离线源）；源可用时提示缺失包与拟执行安装命令，用户确认（或 `--auto-install`）后直接 `yum/dnf/apt` 安装并自动继续原排查流程。
3. **L3 现有源失效但有网 → 按需加载国内可用源再安装**：若探测到系统源不可用（如 CentOS 7 官方源 404、源超时）且外网可达，引导备份原 repo 文件后按发行版加载国内可用镜像源（阿里云/清华等，CentOS 7 自动切 vault + EPEL），刷新缓存后再完成按需安装。
4. **L4 完全无外网 → 离线本地源 / 降级兜底**：检测到无外网且未挂载本地离线源时，提示导入对应发行版的 `ant-eyes-offline-*.tar.gz` 完整离线源包（通过 `ant-eyes sys repo --load-offline <dir>` 一键挂载）；同时在不中断主流程的前提下，尽可能输出基于 `/proc`/`/sys` 的降级只读结果。

### 5.2 发行版兼容矩阵

| 能力维度 | CentOS 7 / 8+ | Ubuntu 18–24 | 麒麟 Kylin V10 | 统信 UOS | 缺失命令处理 |
|---|---|---|---|---|---|
| 包管理与默认可用源 | `yum` / `dnf`（C7 自动配 vault+EPEL） | `apt-get`（清华/阿里源） | `dnf` / `yum` | `apt-get` / `dnf` | 探测源 → 切可用源 → 离线本地源 |
| 防火墙 | `firewalld` | `ufw` | `firewalld` | `firewalld` / `ufw` | 只读展示 `iptables`/`nft` |
| 网卡/路由/ARP | `ip`（无 `-j` 自动文本解析） | `ip -j` | `ip` | `ip` | `/proc/net/dev` + `/proc/net/arp` |
| 端口与连接 | `ss` | `ss` | `ss` | `ss` | `netstat` 兜底 / 按需装 `iproute2` |
| 磁盘 IO | `iostat` | `iostat` | `iostat` | `iostat` | 直读 `/proc/diskstats` + `/proc/<pid>/io` 或按需装 `sysstat` |
| 认证审计日志 | `/var/log/secure` | `/var/log/auth.log` | `/var/log/secure` | `/var/log/secure` 或 `auth.log` | `journalctl -u sshd/ssh` + `last/lastb` |

### 5.3 测试与验收方案
1. **Vitest 单元测试（全核心纯函数高覆盖）**：
   - `core/deps` 与 `sys/repo`：四级依赖解析状态机测试（命令存在 / 源健康直装 / 源失效切国内源 / 离线本地源挂载与无网降级）、repo 文件备份与恢复逻辑。
   - `sys`：多发行版 `df`/`df -i`/`/proc/meminfo`/`ps`/`lsblk` 解析、阈值告警、cron 表达式校验、系统盘防误选拦截。
   - `net`：CentOS 7 文本模式与 Ubuntu JSON 模式 `ip addr`/`ip route`/`ip neigh`/`ss -tulnp` 解析、敏感端口暴露检测。
   - `sec`：`firewalld` 与 `ufw` 命令生成器、富规则转换、SSH `$SSH_CONNECTION` 防锁死护栏、输入注入拦截、`getfacl` 解析。
   - `install`：8 个 Docker Compose 模板在不同版本、自定义镜像前缀、端口与内存限制下生成合法 YAML 及 `.env` 掩码校验。
   - `ops`：Nginx `combined` 与自定义格式日志解析、6 类风控规则正反例样本、`/proc/diskstats` 与 `/proc/<pid>/io` 差值计算、`/var/log/secure` 与 `auth.log` 爆破统计、挖矿/伪装进程/可疑 crontab 规则正反例。
2. **引导脚本与离线包验证**：
   - `bash -n` 静态语法校验 `scripts/bootstrap.sh` 与 `scripts/build-offline-bundle.sh`；
   - 在无预装 Node 的干净 Linux Docker 容器中实测 `bootstrap.sh`（检测缺失 Node → 安装 nvm + Node LTS → 安装 `ant-eyes`），并验证离线本地 repo 挂载与按需装包流程。
3. **Linux 容器端到端冒烟验证**：
   - 在本地 Docker（Ubuntu 与 Rocky/CentOS 类容器）中安装 `npm pack` 产出的 tarball，实跑 `ant-eyes --help`、旧命令提示、`sys status --json`、`sys repo --dry-run`、`net info`、`net ports`、`sec fw --dry-run`、`ops nginx-log`（挂载合成测试日志）、`ops io`、`ops threat`、`install redis --version 7.2-alpine --dry-run` 等全链路验收。
4. **分阶段实施里程碑**（供下一步编写实施计划）：
   - **Phase 1**：项目脚手架重构（TypeScript + tsup + Vitest）、`core/` 基础引擎（含 `deps.ts` 四级装包引擎）与安全护栏、`registry` + 交互主面板、`sys`（含 `sys repo`）与 `net` 全量实现及单测。
   - **Phase 2**：`sec`（firewalld/ufw/rich/whitelist/acl/cert）与 `ops`（traffic/nginx-log/io/audit/threat）全量实现及单测。
   - **Phase 3**：`install`（docker/nginx 本机 + 8 大 Compose 版本化模板 + nvm/python + 实例管理）、`guide` 5 大故障剧本、`scripts/bootstrap.sh` 与 `scripts/build-offline-bundle.sh` 离线源包构建器、README/文档更新、Linux 容器 E2E 与 `npm pack` 最终验收。
