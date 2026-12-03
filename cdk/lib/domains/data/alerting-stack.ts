// TOGAF: Information Architecture Domain — Alerting
// Owner: Operations (SRE). Single KMS-encrypted SNS topic that every CloudWatch alarm in the
// platform publishes to. Subscribers (PagerDuty, Amazon Q Developer in chat apps / Slack, Ops
// Agent Lambda, email) attach to this topic — alarms never reference individual endpoints.
// Kept in its own stack with no dependencies so every other stack can consume it without cycles.

import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';

export interface AlertingStackProps extends cdk.StackProps {
  environment: string;
}

export class AlertingStack extends cdk.Stack {
  public readonly topic: sns.Topic;
  public readonly key: kms.Key;

  constructor(scope: Construct, id: string, props: AlertingStackProps) {
    super(scope, id, props);

    const { environment } = props;
    const isProd = environment === 'prod';

    this.key = new kms.Key(this, 'AlertKey', {
      alias: `alias/idp-alerts-${environment}`,
      description: `IDP ${environment} alert topic encryption`,
      enableKeyRotation: true,
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    // CloudWatch must be able to use the key to publish alarm notifications to an encrypted topic.
    this.key.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
      resources: ['*'], // key policy: '*' means "this key"
      conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
    }));

    this.topic = new sns.Topic(this, 'AlertTopic', {
      topicName: `idp-platform-alerts-${environment}`,
      displayName: `IDP ${environment} alerts`,
      masterKey: this.key,
      enforceSSL: true,
    });

    this.topic.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [this.topic.topicArn],
      conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
    }));

    const email = this.node.tryGetContext('idp:alertEmail') as string | undefined;
    if (email) {
      this.topic.addSubscription(new subs.EmailSubscription(email));
    } else if (isProd) {
      cdk.Annotations.of(this).addWarning(
        'No alert subscriber configured (context idp:alertEmail). Attach PagerDuty/Slack to the topic out of band.',
      );
    }

    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value: this.topic.topicArn,
      exportName: `IdpAlertTopicArn-${environment}`,
    });
  }
}
