#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { enabledServices } from '../lib/config';
import { ServiceStack } from '../lib/service-stack';
import { SharedStack } from '../lib/shared-stack';

const app = new cdk.App();

/**
 * Region is pinned rather than inherited from the shell.
 *
 * Two reasons: a stack deployed to the wrong region looks like it simply vanished,
 * and cross-region references would break the shared rate-limit table. Account
 * comes from the ambient credentials so the same code works for anyone.
 */
const env: cdk.Environment = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: app.node.tryGetContext('region') ?? 'us-east-1',
};

const shared = new SharedStack(app, 'PostosShared', {
  env,
  alertEmail: app.node.tryGetContext('alertEmail'),
  description: 'Postos shared resources: rate-limit counters, cost guardrail',
});

/**
 * One stack per enabled service. A service marked `enabled: false` is skipped
 * entirely, so its package does not have to exist on this machine — which is how
 * post-agent stays documented without blocking a deploy.
 */
for (const service of enabledServices()) {
  const stack = new ServiceStack(app, stackIdFor(service.name), {
    env,
    service,
    rateLimitTable: shared.rateLimitTable,
  });

  // The table must exist before a function is granted access to it.
  stack.addDependency(shared);
}

cdk.Tags.of(app).add('project', 'postos');
cdk.Tags.of(app).add('managed-by', 'postos-infra');

/** `postos-agent` -> `PostosAgent`, giving stack id `Postos-PostosAgent`. */
function stackIdFor(serviceName: string): string {
  const pascal = serviceName
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return `Postos-${pascal}`;
}
