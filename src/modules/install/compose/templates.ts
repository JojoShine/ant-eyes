import {
  validateImageTag,
  validateIpOrCidr,
  validateRegistryPrefix,
} from '../../../core/guard.js';
import {
  DEFAULT_SERVICES_ROOT,
  generateKafkaClusterId,
  generateStrongPassword,
  quoteEnvValue,
  validateInstanceName,
} from '../common.js';

export type ComposeServiceName =
  | 'redis'
  | 'postgresql'
  | 'mysql'
  | 'mongodb'
  | 'minio'
  | 'rustfs'
  | 'kafka'
  | 'rabbitmq';

export const COMPOSE_SERVICE_NAMES: readonly ComposeServiceName[] = [
  'redis',
  'postgresql',
  'mysql',
  'mongodb',
  'minio',
  'rustfs',
  'kafka',
  'rabbitmq',
] as const;

export interface ComposeServiceMeta {
  name: ComposeServiceName;
  title: string;
  image: string;
  recommendedVersions: readonly string[];
  defaultVersion: string;
  defaultPort: number;
  secondaryPort?: number;
  secondaryPortLabel?: string;
  defaultMemLimit: string;
  description: string;
}

export const COMPOSE_SERVICES: Record<ComposeServiceName, ComposeServiceMeta> = {
  redis: {
    name: 'redis',
    title: 'Redis 内存缓存/键值库',
    image: 'redis',
    recommendedVersions: ['7.4-alpine', '7.2-alpine', '6.2-alpine'],
    defaultVersion: '7.4-alpine',
    defaultPort: 6379,
    defaultMemLimit: '512m',
    description: '开启 AOF 持久化与强密码 requirepass，默认绑定 127.0.0.1，含 redis-cli 健康检查',
  },
  postgresql: {
    name: 'postgresql',
    title: 'PostgreSQL 关系型数据库',
    image: 'postgres',
    recommendedVersions: ['16-alpine', '15-alpine', '14-alpine'],
    defaultVersion: '16-alpine',
    defaultPort: 5432,
    defaultMemLimit: '1024m',
    description: 'UTF8 编码初始化、独立 data 持久化卷与 pg_isready 健康检查',
  },
  mysql: {
    name: 'mysql',
    title: 'MySQL 关系型数据库',
    image: 'mysql',
    recommendedVersions: ['8.4', '8.0', '5.7'],
    defaultVersion: '8.4',
    defaultPort: 3306,
    defaultMemLimit: '1024m',
    description: '内置 UTF8MB4 conf/my.cnf、强 root 密码与 mysqladmin ping 健康检查',
  },
  mongodb: {
    name: 'mongodb',
    title: 'MongoDB 文档数据库',
    image: 'mongo',
    recommendedVersions: ['8.0', '7.0', '6.0'],
    defaultVersion: '8.0',
    defaultPort: 27017,
    defaultMemLimit: '1024m',
    description: '强制开启 root 认证鉴权与独立 /data/db 持久化卷',
  },
  minio: {
    name: 'minio',
    title: 'MinIO S3 对象存储',
    image: 'minio/minio',
    recommendedVersions: ['RELEASE.2025-02-28T09-55-16Z', 'latest'],
    defaultVersion: 'RELEASE.2025-02-28T09-55-16Z',
    defaultPort: 9000,
    secondaryPort: 9001,
    secondaryPortLabel: 'Console 控制台端口',
    defaultMemLimit: '1024m',
    description: 'S3 API (9000) + Console 控制台 (9001) 双端口分离、强 root 凭证与持久化卷',
  },
  rustfs: {
    name: 'rustfs',
    title: 'RustFS 高性能 S3 对象存储',
    image: 'rustfs/rustfs',
    recommendedVersions: ['latest'],
    defaultVersion: 'latest',
    defaultPort: 9000,
    secondaryPort: 9001,
    secondaryPortLabel: 'Console 控制台端口',
    defaultMemLimit: '1024m',
    description: 'S3 API (9000) + Web Console (9001) 双端口分离与凭证配置',
  },
  kafka: {
    name: 'kafka',
    title: 'Apache Kafka 消息队列 (KRaft 单机)',
    image: 'apache/kafka',
    recommendedVersions: ['3.9.0', '3.8.1', '3.7.2'],
    defaultVersion: '3.9.0',
    defaultPort: 9092,
    defaultMemLimit: '1024m',
    description: 'KRaft 无 ZooKeeper 单机模式、自动生成 22 位 CLUSTER_ID 与可配对外宣告地址',
  },
  rabbitmq: {
    name: 'rabbitmq',
    title: 'RabbitMQ 消息队列 (含控制台)',
    image: 'rabbitmq',
    recommendedVersions: ['4.0-management-alpine', '3.13-management-alpine'],
    defaultVersion: '4.0-management-alpine',
    defaultPort: 5672,
    secondaryPort: 15672,
    secondaryPortLabel: 'Management Web 控制台端口',
    defaultMemLimit: '1024m',
    description: 'AMQP (5672) + Management 控制台 (15672)、强管理员凭证与持久化卷',
  },
};

export interface ComposeTemplateInput {
  version?: string;
  port?: number;
  secondaryPort?: number;
  bindHost?: string;
  memLimit?: string;
  password?: string;
  username?: string;
  database?: string;
  registryPrefix?: string;
  advertisedHost?: string;
  clusterId?: string;
  instanceName?: string;
  serviceDir?: string;
}

export interface ComposeBundleOutput {
  composeYaml: string;
  envContent: string;
  readmeContent: string;
  extraFiles?: Record<string, string>;
  secondaryPort?: number;
  imageRef: string;
  normalizedRegistryPrefix: string;
  version: string;
  port: number;
  bindHost: string;
  memLimit: string;
  instanceName: string;
  advertisedHost?: string;
  resolvedPassword: string;
}

const MEM_LIMIT_RE = /^[1-9]\d*[kmgKMG]$/;
const IDENTIFIER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const CLUSTER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function validatePortNumber(port: number, label: string): number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label} port: ${String(port)} (expected integer 1-65535)`);
  }
  return port;
}

function validateSafeIdentifier(val: string, label: string): string {
  if (!IDENTIFIER_RE.test(val)) {
    throw new Error(`Invalid ${label}: "${val}"`);
  }
  return val;
}

function validateAdvertisedHost(val: string): string {
  const trimmed = val.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s/\\;|&$`<>'"]/.test(trimmed)) {
    throw new Error(`Invalid advertisedHost: "${val}"`);
  }
  const isIp = validateIpOrCidr(trimmed) && !trimmed.includes('/');
  if (!isIp && !HOSTNAME_RE.test(trimmed)) {
    throw new Error(`Invalid advertisedHost (expected IP or hostname): "${val}"`);
  }
  return trimmed;
}

function formatHostBind(bindHost: string): string {
  return bindHost.includes(':') ? `[${bindHost}]` : bindHost;
}

function resolveSecondaryPort(
  service: ComposeServiceName,
  primaryPort: number,
  overrideSecondary?: number,
): number | undefined {
  if (overrideSecondary !== undefined) {
    const validated = validatePortNumber(overrideSecondary, 'secondary');
    if (validated === primaryPort) {
      throw new Error(`Secondary port (${validated}) must differ from primary port (${primaryPort})`);
    }
    return validated;
  }

  if (service === 'minio' || service === 'rustfs') {
    if (primaryPort === 9000) {
      return 9001;
    }
    return primaryPort === 65535 ? 65534 : primaryPort + 1;
  }

  if (service === 'rabbitmq') {
    if (primaryPort === 5672) {
      return 15672;
    }
    const candidate = primaryPort + 10000;
    if (candidate <= 65535) {
      return candidate;
    }
    return primaryPort === 65535 ? 65534 : 65535;
  }

  return undefined;
}

interface ServiceRenderSpec {
  containerPort: number;
  containerSecondaryPort?: number;
  dataMount: string;
  extraMounts?: string[];
  commandLines?: string[];
  environment: Record<string, string>;
  healthcheckTest: string[];
  healthcheckStartPeriod?: string;
  extraEnvEntries: Array<[string, string]>;
  extraFiles?: Record<string, string>;
  connectionString: string;
  notes: string[];
  advertisedHost?: string;
}

function buildServiceSpec(
  service: ComposeServiceName,
  ctx: {
    port: number;
    secondaryPort?: number;
    bindHost: string;
    password: string;
    username?: string;
    database?: string;
    advertisedHost?: string;
    clusterId?: string;
  },
): ServiceRenderSpec {
  const displayHost = ctx.bindHost === '0.0.0.0' || ctx.bindHost === '::' ? '127.0.0.1' : ctx.bindHost;
  const hostForUri = displayHost.includes(':') ? `[${displayHost}]` : displayHost;

  switch (service) {
    case 'redis': {
      return {
        containerPort: 6379,
        dataMount: './data:/data',
        commandLines: [
          'sh',
          '-c',
          'exec redis-server --appendonly yes --requirepass "$$REDIS_PASSWORD"',
        ],
        environment: {
          REDIS_PASSWORD: '${REDIS_PASSWORD}',
        },
        healthcheckTest: [
          'CMD-SHELL',
          'REDISCLI_AUTH="$$REDIS_PASSWORD" redis-cli ping | grep -q PONG',
        ],
        extraEnvEntries: [['REDIS_PASSWORD', ctx.password]],
        connectionString: `redis://:<REDIS_PASSWORD_IN_.env>@${hostForUri}:${ctx.port}/0`,
        notes: ['AOF 持久化已默认开启 (--appendonly yes)', '密码键名: REDIS_PASSWORD (保存在 .env)'],
      };
    }

    case 'postgresql': {
      const user = validateSafeIdentifier(ctx.username ?? 'postgres', 'username');
      const db = validateSafeIdentifier(ctx.database ?? 'app', 'database');
      return {
        containerPort: 5432,
        dataMount: './data:/var/lib/postgresql/data',
        environment: {
          POSTGRES_USER: '${POSTGRES_USER}',
          POSTGRES_PASSWORD: '${POSTGRES_PASSWORD}',
          POSTGRES_DB: '${POSTGRES_DB}',
          POSTGRES_INITDB_ARGS: '--encoding=UTF8 --locale=C',
        },
        healthcheckTest: [
          'CMD-SHELL',
          'pg_isready -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"',
        ],
        extraEnvEntries: [
          ['POSTGRES_USER', user],
          ['POSTGRES_PASSWORD', ctx.password],
          ['POSTGRES_DB', db],
        ],
        connectionString: `postgresql://${user}:<POSTGRES_PASSWORD_IN_.env>@${hostForUri}:${ctx.port}/${db}`,
        notes: [`默认数据库: ${db}，默认用户: ${user}，编码: UTF8`, '密码键名: POSTGRES_PASSWORD (保存在 .env)'],
      };
    }

    case 'mysql': {
      const db = validateSafeIdentifier(ctx.database ?? 'app', 'database');
      const myCnf = [
        '[client]',
        'default-character-set = utf8mb4',
        '',
        '[mysql]',
        'default-character-set = utf8mb4',
        '',
        '[mysqld]',
        'character-set-server = utf8mb4',
        'collation-server = utf8mb4_unicode_ci',
        'max_connections = 200',
        '',
      ].join('\n');
      return {
        containerPort: 3306,
        dataMount: './data:/var/lib/mysql',
        extraMounts: ['./conf/my.cnf:/etc/mysql/conf.d/my.cnf:ro'],
        environment: {
          MYSQL_ROOT_PASSWORD: '${MYSQL_ROOT_PASSWORD}',
          MYSQL_DATABASE: '${MYSQL_DATABASE}',
        },
        healthcheckTest: [
          'CMD-SHELL',
          'MYSQL_PWD="$$MYSQL_ROOT_PASSWORD" mysqladmin ping -h 127.0.0.1 -uroot --silent',
        ],
        healthcheckStartPeriod: '20s',
        extraEnvEntries: [
          ['MYSQL_ROOT_PASSWORD', ctx.password],
          ['MYSQL_DATABASE', db],
        ],
        extraFiles: { 'conf/my.cnf': myCnf },
        connectionString: `mysql://root:<MYSQL_ROOT_PASSWORD_IN_.env>@${hostForUri}:${ctx.port}/${db}`,
        notes: [
          `默认数据库: ${db}，UTF8MB4 配置挂载自 ./conf/my.cnf`,
          'Root 密码键名: MYSQL_ROOT_PASSWORD (保存在 .env)',
        ],
      };
    }

    case 'mongodb': {
      const user = validateSafeIdentifier(ctx.username ?? 'root', 'username');
      return {
        containerPort: 27017,
        dataMount: './data:/data/db',
        environment: {
          MONGO_INITDB_ROOT_USERNAME: '${MONGO_INITDB_ROOT_USERNAME}',
          MONGO_INITDB_ROOT_PASSWORD: '${MONGO_INITDB_ROOT_PASSWORD}',
        },
        healthcheckTest: [
          'CMD-SHELL',
          'command -v mongosh >/dev/null 2>&1 && mongosh --quiet --eval "db.runCommand({ ping: 1 }).ok" || mongo --quiet --eval "db.runCommand({ ping: 1 }).ok"',
        ],
        healthcheckStartPeriod: '15s',
        extraEnvEntries: [
          ['MONGO_INITDB_ROOT_USERNAME', user],
          ['MONGO_INITDB_ROOT_PASSWORD', ctx.password],
        ],
        connectionString: `mongodb://${user}:<MONGO_INITDB_ROOT_PASSWORD_IN_.env>@${hostForUri}:${ctx.port}/?authSource=admin`,
        notes: [`已启用强制鉴权，Root 用户: ${user}`, '密码键名: MONGO_INITDB_ROOT_PASSWORD (保存在 .env)'],
      };
    }

    case 'minio': {
      const user = validateSafeIdentifier(ctx.username ?? 'minioadmin', 'username');
      return {
        containerPort: 9000,
        containerSecondaryPort: 9001,
        dataMount: './data:/data',
        commandLines: ['server', '/data', '--console-address', ':9001'],
        environment: {
          MINIO_ROOT_USER: '${MINIO_ROOT_USER}',
          MINIO_ROOT_PASSWORD: '${MINIO_ROOT_PASSWORD}',
        },
        healthcheckTest: [
          'CMD-SHELL',
          'curl -sf http://127.0.0.1:9000/minio/health/live >/dev/null 2>&1 || mc ready local',
        ],
        extraEnvEntries: [
          ['MINIO_ROOT_USER', user],
          ['MINIO_ROOT_PASSWORD', ctx.password],
        ],
        connectionString: `S3 API: http://${hostForUri}:${ctx.port} | Console: http://${hostForUri}:${ctx.secondaryPort}`,
        notes: [`管理员账号: ${user}`, '管理员密码键名: MINIO_ROOT_PASSWORD (保存在 .env)'],
      };
    }

    case 'rustfs': {
      const user = validateSafeIdentifier(ctx.username ?? 'rustfsadmin', 'username');
      return {
        containerPort: 9000,
        containerSecondaryPort: 9001,
        dataMount: './data:/data',
        environment: {
          RUSTFS_VOLUMES: '/data',
          RUSTFS_ADDRESS: '0.0.0.0:9000',
          RUSTFS_CONSOLE_ADDRESS: '0.0.0.0:9001',
          RUSTFS_CONSOLE_ENABLE: 'true',
          RUSTFS_ACCESS_KEY: '${RUSTFS_ACCESS_KEY}',
          RUSTFS_SECRET_KEY: '${RUSTFS_SECRET_KEY}',
        },
        healthcheckTest: [
          'CMD-SHELL',
          'curl -sf http://127.0.0.1:9000/health >/dev/null 2>&1 || nc -z 127.0.0.1 9000 >/dev/null 2>&1 || exit 1',
        ],
        extraEnvEntries: [
          ['RUSTFS_ACCESS_KEY', user],
          ['RUSTFS_SECRET_KEY', ctx.password],
        ],
        connectionString: `S3 API: http://${hostForUri}:${ctx.port} | Console: http://${hostForUri}:${ctx.secondaryPort}`,
        notes: [`Access Key: ${user}`, 'Secret Key 键名: RUSTFS_SECRET_KEY (保存在 .env)'],
      };
    }

    case 'kafka': {
      const advertisedHost = validateAdvertisedHost(ctx.advertisedHost ?? displayHost);
      const clusterId = ctx.clusterId ? ctx.clusterId.trim() : generateKafkaClusterId();
      if (!CLUSTER_ID_RE.test(clusterId)) {
        throw new Error(`Invalid Kafka clusterId: "${clusterId}"`);
      }
      return {
        containerPort: 9092,
        dataMount: './data:/var/lib/kafka/data',
        environment: {
          CLUSTER_ID: '${KAFKA_CLUSTER_ID}',
          KAFKA_NODE_ID: '1',
          KAFKA_PROCESS_ROLES: 'broker,controller',
          KAFKA_LISTENERS: 'PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093',
          KAFKA_ADVERTISED_LISTENERS: `PLAINTEXT://\${KAFKA_ADVERTISED_HOST}:${ctx.port}`,
          KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT',
          KAFKA_CONTROLLER_LISTENER_NAMES: 'CONTROLLER',
          KAFKA_CONTROLLER_QUORUM_VOTERS: '1@localhost:9093',
          KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: '1',
          KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: '1',
          KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: '1',
          KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: '0',
          KAFKA_LOG_DIRS: '/var/lib/kafka/data',
        },
        healthcheckTest: [
          'CMD-SHELL',
          '/opt/kafka/bin/kafka-topics.sh --bootstrap-server 127.0.0.1:9092 --list >/dev/null 2>&1 || nc -z 127.0.0.1 9092',
        ],
        healthcheckStartPeriod: '25s',
        extraEnvEntries: [
          ['KAFKA_CLUSTER_ID', clusterId],
          ['KAFKA_ADVERTISED_HOST', advertisedHost],
          ['KAFKA_ADMIN_PASSWORD', ctx.password],
        ],
        connectionString: `PLAINTEXT://${advertisedHost}:${ctx.port}`,
        notes: [
          'KRaft 单节点模式 (免 ZooKeeper)',
          `CLUSTER_ID 与 KAFKA_ADVERTISED_HOST (${advertisedHost}) 保存在 .env`,
        ],
        advertisedHost,
      };
    }

    case 'rabbitmq': {
      const user = validateSafeIdentifier(ctx.username ?? 'admin', 'username');
      return {
        containerPort: 5672,
        containerSecondaryPort: 15672,
        dataMount: './data:/var/lib/rabbitmq',
        environment: {
          RABBITMQ_DEFAULT_USER: '${RABBITMQ_DEFAULT_USER}',
          RABBITMQ_DEFAULT_PASS: '${RABBITMQ_DEFAULT_PASS}',
        },
        healthcheckTest: ['CMD', 'rabbitmq-diagnostics', '-q', 'ping'],
        healthcheckStartPeriod: '20s',
        extraEnvEntries: [
          ['RABBITMQ_DEFAULT_USER', user],
          ['RABBITMQ_DEFAULT_PASS', ctx.password],
        ],
        connectionString: `amqp://${user}:<RABBITMQ_DEFAULT_PASS_IN_.env>@${hostForUri}:${ctx.port}/ | Management: http://${hostForUri}:${ctx.secondaryPort}`,
        notes: [`管理员账号: ${user}`, '管理员密码键名: RABBITMQ_DEFAULT_PASS (保存在 .env)'],
      };
    }
  }
}

function yamlQuote(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function renderComposeYaml(params: {
  service: ComposeServiceName;
  instanceName: string;
  imageRef: string;
  bindHost: string;
  port: number;
  secondaryPort?: number;
  memLimit: string;
  spec: ServiceRenderSpec;
}): string {
  const { service, instanceName, imageRef, bindHost, port, secondaryPort, memLimit, spec } = params;
  const bindPrefix = formatHostBind(bindHost);

  const lines: string[] = [
    'services:',
    `  ${service}:`,
    `    image: ${imageRef}`,
    `    container_name: ${instanceName}`,
    '    restart: unless-stopped',
    `    mem_limit: ${memLimit}`,
  ];

  if (spec.commandLines && spec.commandLines.length > 0) {
    lines.push('    command:');
    for (const arg of spec.commandLines) {
      lines.push(`      - ${yamlQuote(arg)}`);
    }
  }

  lines.push('    environment:');
  for (const [k, v] of Object.entries(spec.environment)) {
    lines.push(`      ${k}: ${yamlQuote(v)}`);
  }

  lines.push('    ports:');
  lines.push(`      - ${yamlQuote(`${bindPrefix}:${port}:${spec.containerPort}`)}`);
  if (secondaryPort !== undefined && spec.containerSecondaryPort !== undefined) {
    lines.push(
      `      - ${yamlQuote(`${bindPrefix}:${secondaryPort}:${spec.containerSecondaryPort}`)}`,
    );
  }

  lines.push('    volumes:');
  lines.push(`      - ${spec.dataMount}`);
  for (const mount of spec.extraMounts ?? []) {
    lines.push(`      - ${mount}`);
  }

  lines.push(
    '    logging:',
    '      driver: json-file',
    '      options:',
    '        max-size: "20m"',
    '        max-file: "3"',
    '    healthcheck:',
    `      test: [${spec.healthcheckTest.map(yamlQuote).join(', ')}]`,
    '      interval: 10s',
    '      timeout: 5s',
    '      retries: 6',
    `      start_period: ${spec.healthcheckStartPeriod ?? '10s'}`,
    '',
  );

  return lines.join('\n');
}

function renderEnvFile(params: {
  service: ComposeServiceName;
  instanceName: string;
  version: string;
  imageRef: string;
  registryPrefix: string;
  port: number;
  secondaryPort?: number;
  bindHost: string;
  memLimit: string;
  extraEnvEntries: Array<[string, string]>;
}): string {
  const entries: Array<[string, string]> = [
    ['SERVICE_NAME', params.service],
    ['INSTANCE_NAME', params.instanceName],
    ['SERVICE_VERSION', params.version],
    ['IMAGE_REF', params.imageRef],
    ['REGISTRY_PREFIX', params.registryPrefix],
    ['SERVICE_PORT', String(params.port)],
    ...(params.secondaryPort !== undefined ? ([['CONSOLE_PORT', String(params.secondaryPort)]] as [string, string][]) : []),
    ['BIND_HOST', params.bindHost],
    ['MEM_LIMIT', params.memLimit],
    ...params.extraEnvEntries,
  ];

  const lines = [
    `# ant-eyes v4 managed environment for ${params.instanceName} (chmod 0600)`,
    ...entries.map(([k, v]) => `${k}=${quoteEnvValue(v)}`),
    '',
  ];
  return lines.join('\n');
}

function renderReadmeFile(params: {
  meta: ComposeServiceMeta;
  instanceName: string;
  serviceDir: string;
  imageRef: string;
  port: number;
  secondaryPort?: number;
  bindHost: string;
  memLimit: string;
  spec: ServiceRenderSpec;
}): string {
  const { meta, instanceName, serviceDir, imageRef, port, secondaryPort, bindHost, memLimit, spec } = params;
  const lines = [
    `ant-eyes v4 Compose 部署说明 — ${meta.title} (${instanceName})`,
    '='.repeat(64),
    `部署目录: ${serviceDir}`,
    `镜像版本: ${imageRef}`,
    `绑定地址: ${bindHost}`,
    `主端口  : ${port}${secondaryPort !== undefined ? ` | ${meta.secondaryPortLabel ?? '管理端口'}: ${secondaryPort}` : ''}`,
    `内存上限: ${memLimit}`,
    '',
    '连接方式 (账号与随机密码安全保存在同目录 .env 文件，权限 0600，绝不在此文件或终端明文回显):',
    `  连接串参考: ${spec.connectionString}`,
    `  查看凭据  : cat ${serviceDir}/.env`,
    ...spec.notes.map((n) => `  - ${n}`),
    '',
    '标准 Docker Compose 手工运维命令 (零锁定，可完全脱离 ant-eyes 使用):',
    `  cd ${serviceDir}`,
    '  docker compose up -d            # 启动 / 后台拉起',
    '  docker compose ps               # 查看容器与健康状态',
    '  docker compose logs -f --tail 100  # 实时查看日志',
    '  docker compose restart          # 重启容器',
    '  docker compose down             # 停止并移除容器 (保留 ./data 数据)',
    '',
    '版本升级与卸载:',
    '  升级: 修改 docker-compose.yml 中 image: 标签后执行 docker compose pull && docker compose up -d',
    `  卸载: docker compose down && rm -rf ${serviceDir}`,
    '',
  ];
  return lines.join('\n');
}

/**
 * Render a complete Compose v2 bundle (`docker-compose.yml`, `.env`, `README.txt`, and optional `extraFiles`)
 * for one of the 8 supported middleware services with strict input validation and zero plaintext secret leaks in YAML/README.
 */
export function renderComposeBundle(
  service: ComposeServiceName,
  input: ComposeTemplateInput,
): ComposeBundleOutput {
  const meta = COMPOSE_SERVICES[service];
  if (!meta) {
    throw new Error(
      `Unsupported Compose service "${String(service)}". Supported: ${COMPOSE_SERVICE_NAMES.join(', ')}`,
    );
  }

  const version = (input.version ?? meta.defaultVersion).trim();
  if (!validateImageTag(version)) {
    throw new Error(`Invalid Docker image tag: "${version}"`);
  }

  const port = validatePortNumber(input.port ?? meta.defaultPort, 'primary');
  const secondaryPort = resolveSecondaryPort(service, port, input.secondaryPort);

  const bindHost = (input.bindHost ?? '127.0.0.1').trim();
  if (!validateIpOrCidr(bindHost) || bindHost.includes('/')) {
    throw new Error(`Invalid bindHost IP address (no CIDR slash allowed): "${bindHost}"`);
  }

  const memLimit = (input.memLimit ?? meta.defaultMemLimit).trim();
  if (!MEM_LIMIT_RE.test(memLimit)) {
    throw new Error(`Invalid memLimit "${memLimit}" (expected positive integer followed by k/m/g, e.g. 512m or 1g)`);
  }

  const normalizedRegistryPrefix = validateRegistryPrefix((input.registryPrefix ?? '').trim());
  const imageRef = normalizedRegistryPrefix
    ? `${normalizedRegistryPrefix}/${meta.image}:${version}`
    : `${meta.image}:${version}`;

  const password = input.password !== undefined ? input.password : generateStrongPassword(20);
  if (typeof password !== 'string' || password.length === 0 || /[\r\n\0]/.test(password)) {
    throw new Error('Password must be a non-empty string without newlines or null bytes');
  }

  const instanceName = (input.instanceName ?? `${service}-${port}`).trim();
  if (!validateInstanceName(instanceName)) {
    throw new Error(`Invalid instance name: "${instanceName}"`);
  }

  const serviceDir = input.serviceDir ?? `${DEFAULT_SERVICES_ROOT}/${instanceName}`;

  const spec = buildServiceSpec(service, {
    port,
    secondaryPort,
    bindHost,
    password,
    username: input.username,
    database: input.database,
    advertisedHost: input.advertisedHost,
    clusterId: input.clusterId,
  });

  const composeYaml = renderComposeYaml({
    service,
    instanceName,
    imageRef,
    bindHost,
    port,
    secondaryPort,
    memLimit,
    spec,
  });

  const envContent = renderEnvFile({
    service,
    instanceName,
    version,
    imageRef,
    registryPrefix: normalizedRegistryPrefix,
    port,
    secondaryPort,
    bindHost,
    memLimit,
    extraEnvEntries: spec.extraEnvEntries,
  });

  const readmeContent = renderReadmeFile({
    meta,
    instanceName,
    serviceDir,
    imageRef,
    port,
    secondaryPort,
    bindHost,
    memLimit,
    spec,
  });

  return {
    composeYaml,
    envContent,
    readmeContent,
    ...(spec.extraFiles ? { extraFiles: spec.extraFiles } : {}),
    ...(secondaryPort !== undefined ? { secondaryPort } : {}),
    imageRef,
    normalizedRegistryPrefix,
    version,
    port,
    bindHost,
    memLimit,
    instanceName,
    ...(spec.advertisedHost !== undefined ? { advertisedHost: spec.advertisedHost } : {}),
    resolvedPassword: password,
  };
}
