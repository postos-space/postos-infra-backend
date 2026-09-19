import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';

export interface SharedStackProps extends cdk.StackProps {
  /** If set, a $1 budget notification goes here. Strongly recommended. */
  readonly alertEmail?: string;
}

/**
 * Resources shared by every backend service.
 *
 * The rate-limit table is shared rather than per-service for a free-tier reason
 * that is easy to miss: DynamoDB's always-free 25 read and 25 write capacity
 * units are **per account**, not per table. Two services with 25/25 each would
 * put the account over the line. Keys are namespaced by service instead.
 */
export class SharedStack extends cdk.Stack {
  public readonly rateLimitTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props: SharedStackProps = {}) {
    super(scope, id, props);

    this.rateLimitTable = new dynamodb.Table(this, 'RateLimitTable', {
      tableName: 'postos-rate-limits',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },

      // PROVISIONED, deliberately. On-demand is billed from the first request and
      // has no free allowance; the always-free tier only covers provisioned
      // capacity. 25/25 is the entire free allowance, so it is also the ceiling.
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: 25,
      writeCapacity: 25,

      // Without TTL the table grows one row per user, per route, per window,
      // forever — and storage is the other half of the free tier.
      timeToLiveAttribute: 'expiresAt',

      // Counters are disposable; point-in-time recovery would be paid storage for
      // data that is meaningless a minute later.
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'RateLimitTableName', {
      value: this.rateLimitTable.tableName,
      description: 'Shared rate-limit counter table',
    });

    if (props.alertEmail) {
      this.addCostAlarm(props.alertEmail);
    } else {
      cdk.Annotations.of(this).addWarning(
        'No alertEmail set — nothing will tell you when this account stops being free. ' +
          'Pass -c alertEmail=you@example.com.',
      );
    }
  }

  /**
   * A $1 budget notification.
   *
   * The whole architecture is chosen to cost nothing, which means any charge at
   * all is a signal that something is misconfigured — a NAT Gateway, an
   * on-demand table, provisioned concurrency. Catching that in week one rather
   * than at the end of the month is worth more than any dashboard. AWS Budgets
   * allows two budgets at no cost.
   */
  private addCostAlarm(email: string): void {
    new budgets.CfnBudget(this, 'ZeroCostBudget', {
      budget: {
        budgetName: 'postos-should-be-free',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: 1, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: 100,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [{ subscriptionType: 'EMAIL', address: email }],
        },
        {
          // Forecast catches a slow leak — an always-on resource billing hourly —
          // before the month's actual spend crosses the line.
          notification: {
            notificationType: 'FORECASTED',
            comparisonOperator: 'GREATER_THAN',
            threshold: 100,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [{ subscriptionType: 'EMAIL', address: email }],
        },
      ],
    });
  }
}
