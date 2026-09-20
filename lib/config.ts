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
   * Git repository to deploy from. `scripts/deploy.sh` clones its `main` branch
   * fresh into `.build/<name>` and builds there, so uncommitted or unpushed work
   * on this machine can never reach production.
   */
  readonly repo: string;

  /**
   * Set false to keep an entry documented without deploying it. A disabled
   * service is not synthesized, so it need not have been built.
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
  // AWS S3 through the S3-compatible provider; the bucket is created by the stack.
  STORAGE_DRIVER: 's3',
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
    name: 'marketing-agent',
    repo: 'https://github.com/postos-space/marketing-agent.git',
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
      // 5 generations at once: 50 users clicking together clear in ~20 min instead
      // of ~50. The ceiling is the account, not this number — new AWS accounts
      // allow 10 concurrent Lambdas in total, and the API needs the other 5.
      // Raise the account quota to 1000 (free) before going higher. Postgres
      // connections are this x DATABASE_POOL_MAX, so use Neon's pooled URL.
      maxConcurrency: 5,
    },
    secretParameters: [
      '/postos/marketing-agent/DATABASE_URL',
      '/postos/marketing-agent/JWT_SECRET',
      // Not created yet; a missing parameter is warned about, not fatal.
      '/postos/marketing-agent/AI_API_KEY',
      '/postos/marketing-agent/CLOUDFLARE_IMAGE_API_KEY',
    ],
    environment: {
      ...COMMON_ENVIRONMENT,
      // TEMPORARY: no Anthropic key in SSM yet, and the app refuses to boot with
      // AI_PROVIDER=anthropic and no key. 'mock' returns placeholder copy so the
      // rest of the pipeline is real. Add AI_API_KEY to SSM, then flip this back.
      AI_PROVIDER: 'mock',
      AI_MODEL: 'claude-sonnet-5',
    },
  },

  {
    // Not deployable yet: a pnpm monorepo whose NestJS app is apps/api, and it has
    // no build:lambda script. Add both, then flip enabled.
    name: 'post-agent',
    repo: 'https://github.com/postos-space/post-agent.git',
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

/**
 * Frontends on Cloudflare. CDK cannot manage Cloudflare, so these are not stacks:
 * `scripts/deploy.sh` clones `main`, runs `npm ci`, then the repo's own
 * `npm run deploy` (which runs wrangler). Each repo's wrangler config is the
 * source of truth for its Worker name and domains.
 */
export interface FrontendDefinition {
  readonly name: string;
  readonly repo: string;
}

export const FRONTENDS: readonly FrontendDefinition[] = [
  // Static export served as assets, bound to postos.space and www.
  { name: 'landing', repo: 'https://github.com/krishna9358/postos.git' },
  // OpenNext on Workers; see its wrangler.jsonc for when to go static.
  { name: 'dashboard', repo: 'https://github.com/postos-space/dashboard-frontend.git' },
];

export function enabledServices(): readonly ServiceDefinition[] {
  return SERVICES.filter((service) => service.enabled);
}

/** `marketing-agent` -> `MarketingAgent`, giving stack id `Postos-MarketingAgent`. */
export function stackIdFor(serviceName: string): string {
  const pascal = serviceName
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return `Postos-${pascal}`;
}
