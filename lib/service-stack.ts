import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';
import { BackendService } from './backend-service';
import type { ServiceDefinition } from './config';

export interface ServiceStackProps extends cdk.StackProps {
  readonly service: ServiceDefinition;
  readonly rateLimitTable: dynamodb.Table;
}

/**
 * One stack per backend service, so a bad deploy of one cannot roll back the
 * other and each has its own set of outputs to read.
 */
export class ServiceStack extends cdk.Stack {
  public readonly backend: BackendService;

  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, {
      ...props,
      description: `Postos backend: ${props.service.name}`,
    });

    this.backend = new BackendService(this, 'Backend', {
      service: props.service,
      rateLimitTable: props.rateLimitTable,
    });

    cdk.Tags.of(this).add('project', 'postos');
    cdk.Tags.of(this).add('service', props.service.name);
  }
}
