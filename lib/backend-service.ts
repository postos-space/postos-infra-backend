import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { MAX_RECEIVE_COUNT, type ServiceDefinition } from './config';

export interface BackendServiceProps {
  readonly service: ServiceDefinition;
  readonly rateLimitTable: dynamodb.Table;
}

/**
 * One backend service: an HTTP Lambda, a worker Lambda, and the queue between
 * them. Both functions run the same zip and differ only by handler.
 *
 * Two decisions here are what keep this in the always-free tier, and both are
 * easy to undo by accident:
 *
 *   - **No VPC.** Attaching one forces a NAT Gateway at roughly $32/month, more
 *     than the EC2 instance this design exists to avoid. It is also why the
 *     database must be reachable over public TLS (Neon, Supabase) rather than RDS.
 *   - **No provisioned concurrency.** It would fix cold starts, and it explicitly
 *     voids the Lambda free tier.
 */
export class BackendService extends Construct {
  public readonly api: lambda.Function;
  public readonly worker: lambda.Function;
  public readonly assets: s3.Bucket;
  public readonly queue: sqs.Queue;
  public readonly deadLetterQueue: sqs.Queue;
  public readonly apiUrl: lambda.FunctionUrl;

  constructor(scope: Construct, id: string, props: BackendServiceProps) {
    super(scope, id);

    const { service, rateLimitTable } = props;
    const code = this.resolveCode(service);

    /**
     * Generated images and rendered assets.
     *
     * S3 rather than R2 because R2 requires a card on file. Unlike the rest of
     * this stack it is not always-free: storage is pennies, but downloads are
     * ~$0.09/GB, which is the one line item that grows with traffic. Objects are
     * private and served through pre-signed URLs, so no public-read ACL and no
     * bucket policy is needed. RETAIN: generated work outlives the stack.
     */
    this.assets = new s3.Bucket(this, 'Assets', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.deadLetterQueue = new sqs.Queue(this, 'ContentGenerationDlq', {
      queueName: `${service.name}-content-generation-dlq`,
      // Long enough to notice and inspect a poison message by hand.
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
    });

    this.queue = new sqs.Queue(this, 'ContentGenerationQueue', {
      queueName: `${service.name}-content-generation`,
      // Must exceed the worker's timeout, or SQS hands the same message to a
      // second container while the first is still working. AWS recommends 6x.
      visibilityTimeout: cdk.Duration.seconds(
        Math.min(service.worker.timeoutSeconds * 6, 43_200),
      ),
      deadLetterQueue: {
        queue: this.deadLetterQueue,
        maxReceiveCount: MAX_RECEIVE_COUNT,
      },
      enforceSSL: true,
    });

    const sharedEnvironment: Record<string, string> = {
      ...service.environment,
      // AWS_REGION is deliberately absent: it is a reserved Lambda variable that
      // the runtime sets itself, and setting it here is rejected at deploy.
      SQS_CONTENT_GENERATION_URL: this.queue.queueUrl,
      RATE_LIMIT_TABLE: rateLimitTable.tableName,

      // The storage provider is S3-compatible, so AWS S3 is configured through the
      // same R2_* names. No access keys: the functions' IAM role signs requests,
      // which is why R2_ACCESS_KEY/R2_SECRET_KEY are not in secretParameters.
      R2_ENDPOINT: `https://s3.${cdk.Stack.of(this).region}.amazonaws.com`,
      R2_BUCKET: this.assets.bucketName,
      R2_REGION: cdk.Stack.of(this).region,
      R2_FORCE_PATH_STYLE: 'false',

      // The application reads these names from Parameter Store at boot. Values are
      // never passed here: a Lambda environment variable is stored in plaintext
      // and visible in the CloudFormation template.
      CONFIG_SOURCE: 'ssm',
      SSM_SECRET_PARAMETERS: service.secretParameters.join(','),
    };

    this.api = new lambda.Function(this, 'Api', {
      functionName: `${service.name}-api`,
      code,
      handler: 'dist/lambda.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      // Must match the ARCH the zip was built with (scripts/build-lambda.sh
      // defaults to arm64). A mismatch fails when sharp's native binary loads,
      // not at deploy time.
      architecture: lambda.Architecture.ARM_64,
      memorySize: service.api.memoryMb,
      timeout: cdk.Duration.seconds(service.api.timeoutSeconds),
      environment: sharedEnvironment,
      logGroup: this.logGroup('ApiLogs', `/aws/lambda/${service.name}-api`),
    });

    this.worker = new lambda.Function(this, 'Worker', {
      functionName: `${service.name}-worker`,
      code,
      handler: 'dist/sqs-handler.handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: service.worker.memoryMb,
      timeout: cdk.Duration.seconds(service.worker.timeoutSeconds),
      environment: sharedEnvironment,
      logGroup: this.logGroup('WorkerLogs', `/aws/lambda/${service.name}-worker`),
    });

    this.worker.addEventSource(
      new SqsEventSource(this.queue, {
        batchSize: service.worker.batchSize,
        // Without this the handler's response is ignored and any throw redelivers
        // the whole batch, re-running generations that already succeeded.
        reportBatchItemFailures: true,
        // Caps concurrent invocations, which is really a cap on simultaneous
        // Postgres connections and on how fast a bug can burn the free tier.
        maxConcurrency: service.worker.maxConcurrency,
      }),
    );

    // Public by design: authentication is the application's JWT guard, and an
    // authenticated Function URL would require callers to sign requests with
    // SigV4. Free, unlike API Gateway, whose free tier is 12-month.
    //
    // No `cors` here, deliberately. Lambda adds its own CORS headers *in addition*
    // to whatever the function returns, and NestJS already sets them — the browser
    // then sees `Access-Control-Allow-Origin: <origin>, <origin>` and rejects every
    // response as a CORS failure. One layer has to own CORS, and it is the app:
    // only the app knows which origins may send credentials.
    this.apiUrl = this.api.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
    });

    this.grantPermissions(service, rateLimitTable);
    this.addOutputs(service);
  }

  /**
   * Resolves the deployment zip.
   *
   * A missing zip is reported as a CDK error annotation rather than a thrown
   * exception, which scopes the failure to this stack. Throwing here would abort
   * synthesis of the whole app, so an unbuilt service would block `cdk diff` on
   * the shared stack too — and CDK would report it as a missing directory at a
   * path the user never typed.
   */
  private resolveCode(service: ServiceDefinition): lambda.Code {
    // Built by scripts/deploy.sh from a fresh clone of the repo's main branch.
    const zipPath = path.resolve(
      __dirname,
      '..',
      '.build',
      service.name,
      'dist-lambda/postos-lambda.zip',
    );

    if (fs.existsSync(zipPath)) {
      return lambda.Code.fromAsset(zipPath);
    }

    cdk.Annotations.of(this).addError(
      `No deployment package for "${service.name}" at ${zipPath}. ` +
        `Build it with: ./scripts/deploy.sh ${service.name} — ` +
        `or set enabled: false for this service in lib/config.ts.`,
    );

    // Never deployed: the error above fails synthesis for this stack. It exists
    // only so the rest of the tree can finish building and report its own problems
    // in the same run.
    return lambda.Code.fromInline('exports.handler = async () => {};');
  }

  /**
   * Explicit log groups with a short retention.
   *
   * CloudWatch's free tier covers 5 GB of ingestion and 5 GB of storage per month
   * across the account. Ingestion is what the application controls; retention is
   * what keeps stored volume from ratcheting up month over month. Left to itself,
   * Lambda creates log groups that never expire.
   */
  private logGroup(id: string, logGroupName: string): logs.LogGroup {
    return new logs.LogGroup(this, id, {
      logGroupName,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }

  private grantPermissions(
    service: ServiceDefinition,
    rateLimitTable: dynamodb.Table,
  ): void {
    // Only the API produces; only the worker consumes. Granting both directions
    // to both functions would work and would hide a mistake later.
    this.queue.grantSendMessages(this.api);
    this.queue.grantConsumeMessages(this.worker);

    // The worker enqueues nothing today, and the API counts rate limits while the
    // worker does not — so neither gets the other's permission.
    rateLimitTable.grantReadWriteData(this.api);

    // The worker writes generated images; the API reads them to sign download URLs.
    this.assets.grantReadWrite(this.worker);
    this.assets.grantRead(this.api);

    if (service.secretParameters.length === 0) return;

    const stack = cdk.Stack.of(this);
    const parameterArns = service.secretParameters.map((name) =>
      stack.formatArn({
        service: 'ssm',
        resource: 'parameter',
        // SSM parameter ARNs omit the leading slash of the name.
        resourceName: name.replace(/^\//, ''),
      }),
    );

    const readSecrets = new iam.PolicyStatement({
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: parameterArns,
    });

    // SecureString parameters are encrypted with the account's default SSM key,
    // so read access alone is not enough to see the value.
    const decrypt = new iam.PolicyStatement({
      actions: ['kms:Decrypt'],
      resources: ['*'],
      conditions: {
        StringEquals: {
          'kms:ViaService': `ssm.${stack.region}.amazonaws.com`,
        },
      },
    });

    for (const fn of [this.api, this.worker]) {
      fn.addToRolePolicy(readSecrets);
      fn.addToRolePolicy(decrypt);
    }
  }

  private addOutputs(service: ServiceDefinition): void {
    new cdk.CfnOutput(this, 'ApiUrl', {
      value: this.apiUrl.url,
      description: `${service.name} HTTP endpoint — point the frontend at this`,
    });
    new cdk.CfnOutput(this, 'AssetsBucket', {
      value: this.assets.bucketName,
      description: `${service.name} generated-asset storage`,
    });
    new cdk.CfnOutput(this, 'QueueUrl', {
      value: this.queue.queueUrl,
      description: `${service.name} content-generation queue`,
    });
    new cdk.CfnOutput(this, 'DlqUrl', {
      value: this.deadLetterQueue.queueUrl,
      description: `${service.name} dead-letter queue — check this when jobs vanish`,
    });
  }
}
