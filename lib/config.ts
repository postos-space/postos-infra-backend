/**
 * The service registry — the one file to read to know what exists.
 *
 * Everything deployable is listed here. Adding a backend means adding an entry,
 * not writing a stack.
 */

export interface ServiceDefinition {
  /** Stack and resource name prefix. Kebab-case. */
  readonly name: string;

  /**
   * Path to the backend package, relative to this infra package. The build zip is
   * expected at `<packagePath>/dist-lambda/postos-lambda.zip`.
   */
  readonly packagePath: string;

  /**
   * Set false to keep an entry documented without deploying it. A disabled
   * service is not synthesized, so its package need not exist on this machine.
   */
  readonly enabled: boolean;

  readonly api: {
    readonly memoryMb: number;
    readonly timeoutSeconds: number;
  };

  readonly worker: {
    readonly memoryMb: number;
    /** Lambda's ceiling is 900s. Generation that needs longer wants Step Functions. */
    readonly timeoutSeconds: number;
    /** Records per invocation. Small: the worker processes them sequentially. */
    readonly batchSize: number;
    /** Caps concurrent invocations — also caps Postgres connections. */
    readonly maxConcurrency: number;
  };

  /**
   * SSM Parameter Store names holding secrets. CloudFormation cannot create
   * SecureString parameters, so these are made once by `scripts/create-secrets.sh`
   * and only read here — the values never enter a CDK template.
   */
  readonly secretParameters: readonly string[];

  /** Non-secret environment. Queue URL, table name, and region are added by the stack. */
  readonly environment: Readonly<Record<string, string>>;
}

/**
 * Attempts before a message goes to the dead-letter queue.
 *
 * MUST equal `DEFAULT_MAX_ATTEMPTS` in the backend's queue.constants.ts. If they
 * drift, the handler marks jobs FAILED while SQS is still retrying them.
 */
export const MAX_RECEIVE_COUNT = 3;

const COMMON_ENVIRONMENT = {
  NODE_ENV: 'production',
  QUEUE_DRIVER: 'sqs',
  STORAGE_DRIVER: 'r2',
  RATE_LIMIT_DRIVER: 'dynamodb',

  // Without this, rendering succeeds and every headline comes out as tofu boxes:
  // libvips resolves font-family through fontconfig, and the managed runtime
  // ships no fonts. The zip bundles them at this path.
  FONTCONFIG_PATH: '/var/task/fonts',

  // Per container, not per account. Warm containers each hold their own pool, so
  // the real total is this times concurrency — and a free-tier Postgres allows
  // only a few dozen connections in all.
  DATABASE_POOL_MAX: '2',
} as const;

export const SERVICES: readonly ServiceDefinition[] = [
  {
    name: 'postos-agent',
    packagePath: '../postos-agent',
    enabled: true,
    api: {
      memoryMb: 1024,
      // Nothing synchronous should come close to this; generation is queued.
      timeoutSeconds: 30,
    },
    worker: {
      // sharp holds uncompressed pixel buffers, and Lambda scales CPU with
      // memory — 2 GB renders materially faster than 1 GB, at the same GB-second
      // cost for half the duration.
      memoryMb: 2048,
      timeoutSeconds: 900,
      batchSize: 1,
      maxConcurrency: 2,
    },
    secretParameters: [
      '/postos/postos-agent/DATABASE_URL',
      '/postos/postos-agent/JWT_SECRET',
      '/postos/postos-agent/AI_API_KEY',
      '/postos/postos-agent/CLOUDFLARE_IMAGE_API_KEY',
      '/postos/postos-agent/R2_ACCESS_KEY',
      '/postos/postos-agent/R2_SECRET_KEY',
    ],
    environment: {
      ...COMMON_ENVIRONMENT,
      AI_PROVIDER: 'anthropic',
      AI_MODEL: 'claude-opus-5',
    },
  },

  {
    // Not on this machine yet. Clone it to ../post-agent, point packagePath at
    // it, flip enabled, and `npm run deploy` picks it up — nothing else changes.
    name: 'post-agent',
    packagePath: '../post-agent',
    enabled: false,
    api: { memoryMb: 1024, timeoutSeconds: 30 },
    worker: {
      memoryMb: 1024,
      timeoutSeconds: 900,
      batchSize: 1,
      maxConcurrency: 2,
    },
    secretParameters: [
      '/postos/post-agent/DATABASE_URL',
      '/postos/post-agent/JWT_SECRET',
    ],
    environment: { ...COMMON_ENVIRONMENT },
  },
];

export function enabledServices(): readonly ServiceDefinition[] {
  return SERVICES.filter((service) => service.enabled);
}
