import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { createIdpStacks, IdpStacks } from '../lib/idp-app';

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';

function build(envName: string): IdpStacks {
  process.env.CDK_DEFAULT_ACCOUNT = ACCOUNT;
  process.env.CDK_REGION = REGION;
  const app = new cdk.App({
    context: {
      env: envName,
      [`availability-zones:account=${ACCOUNT}:region=${REGION}`]: [`${REGION}a`, `${REGION}b`, `${REGION}c`],
    },
  });
  return createIdpStacks(app);
}

// Collect every IAM statement (inline policies + managed policies + role inline) from a template.
function statements(t: Template, type: string): any[] {
  const out: any[] = [];
  for (const r of Object.values(t.findResources(type)) as any[]) {
    const docs = [r.Properties?.PolicyDocument, ...(r.Properties?.Policies ?? []).map((p: any) => p.PolicyDocument)];
    for (const d of docs) if (d) out.push(...[].concat(d.Statement));
  }
  return out;
}
const arr = (x: any): any[] => (x === undefined ? [] : [].concat(x));

describe.each(['dev', 'prod'])('IDP stacks (%s)', (envName) => {
  const s = build(envName);
  const isProd = envName === 'prod';

  test('stack ids', () => {
    expect(s.network.stackName).toBe(`IdpNetworkStack-${envName}`);
    expect(s.compute.stackName).toBe(`IdpEksStack-${envName}`);
    expect(s.alerting.stackName).toBe(`IdpAlertingStack-${envName}`);
    expect(s.platformApi.stackName).toBe(`IdpPlatformApiStack-${envName}`);
    expect(s.backstage.stackName).toBe(`IdpBackstageStack-${envName}`);
    expect(s.observability.stackName).toBe(`IdpObservabilityStack-${envName}`);
  });

  test('all stacks synthesize', () => {
    for (const st of Object.values(s)) {
      expect(() => Template.fromStack(st)).not.toThrow();
    }
  });

  test('network: flow logs and VPC endpoints exist', () => {
    const t = Template.fromStack(s.network);
    t.resourceCountIs('AWS::EC2::FlowLog', 1);
    t.hasResourceProperties('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Gateway' });
  });

  test('compute: cluster endpoint, version and logging', () => {
    const t = Template.fromStack(s.compute);
    const clusters = Object.values(t.findResources('Custom::AWSCDK-EKS-Cluster')) as any[];
    expect(clusters).toHaveLength(1);
    const cfg = clusters[0].Properties.Config;
    expect(cfg.version).toBe('1.36');
    expect(cfg.resourcesVpcConfig.endpointPrivateAccess).toBe(true);
    expect(cfg.resourcesVpcConfig.endpointPublicAccess).toBe(!isProd);
    expect(cfg.logging.clusterLogging[0].enabled).toBe(true);
  });

  test('compute: node role has no wildcard IAM and only managed AWS policies', () => {
    const t = Template.fromStack(s.compute);
    t.hasResourceProperties('AWS::IAM::Role', {
      RoleName: `idp-eks-node-${envName}`,
      ManagedPolicyArns: Match.arrayWith([
        Match.objectLike({ 'Fn::Join': ['', Match.arrayWith([Match.stringLikeRegexp('AmazonEKSWorkerNodePolicy')])] }),
      ]),
    });
    const nodeRole = Object.values(t.findResources('AWS::IAM::Role')).find(
      (r: any) => r.Properties.RoleName === `idp-eks-node-${envName}`,
    ) as any;
    expect(nodeRole.Properties.Policies ?? []).toHaveLength(0);
    // No customer-managed/inline policy may be attached to the node role.
    const nodeRoleId = Object.keys(t.findResources('AWS::IAM::Role')).find(
      (k) => (t.findResources('AWS::IAM::Role') as any)[k] === nodeRole,
    )!;
    for (const p of Object.values(t.findResources('AWS::IAM::Policy')) as any[]) {
      expect(JSON.stringify(p.Properties.Roles ?? [])).not.toContain(nodeRoleId);
    }
  });

  test('compute: add-ons present, admin role not assumable by eks service', () => {
    const t = Template.fromStack(s.compute);
    t.resourceCountIs('AWS::EKS::Addon', 5);
    t.hasResourceProperties('AWS::EKS::Addon', {
      AddonName: 'aws-ebs-csi-driver',
      ServiceAccountRoleArn: Match.anyValue(),
    });
    const admin = Object.values(t.findResources('AWS::IAM::Role')).find(
      (r: any) => r.Properties.RoleName === `idp-eks-admin-${envName}`,
    ) as any;
    expect(JSON.stringify(admin.Properties.AssumeRolePolicyDocument)).not.toContain('eks.amazonaws.com');
  });

  test('compute: prod add-ons without pins emit warnings, dev does not', () => {
    const warnings = Template.fromStack(s.compute) && s.compute.node
      .findAll()
      .flatMap((c) => c.node.metadata)
      .filter((m) => m.type === 'aws:cdk:warning' && String(m.data).includes('not pinned'));
    expect(warnings.length).toBe(isProd ? 5 : 0);
  });

  test('IRSA trust policies use CfnJson (no token map keys) and scoped subjects', () => {
    const t = Template.fromStack(s.observability);
    const role = Object.values(t.findResources('AWS::IAM::Role')).find(
      (r: any) => r.Properties.RoleName === `idp-otel-collector-${envName}`,
    ) as any;
    expect(JSON.stringify(role.Properties.AssumeRolePolicyDocument)).toContain('AssumeRoleWithWebIdentity');
    expect(JSON.stringify(role.Properties.AssumeRolePolicyDocument)).not.toMatch(/system:serviceaccount:[^"]*\*/);
  });

  test('observability: no wildcard action IAM; wildcard resource only for X-Ray', () => {
    const t = Template.fromStack(s.observability);
    for (const st of statements(t, 'AWS::IAM::Policy')) {
      for (const a of arr(st.Action)) expect(a).not.toMatch(/^\*$|:\*$/);
      if (arr(st.Resource).includes('*')) {
        expect(arr(st.Action).every((a: string) => a.startsWith('xray:'))).toBe(true);
      }
    }
    t.resourceCountIs('AWS::APS::Workspace', 1);
    t.resourceCountIs('AWS::S3::Bucket', isProd ? 1 : 0);
  });

  test('platform api: internal ALB, MFA required, no wildcard IAM actions', () => {
    const t = Template.fromStack(s.platformApi);
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal' });
    t.hasResourceProperties('AWS::Cognito::UserPool', {
      MfaConfiguration: 'ON',
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    });
    t.hasResourceProperties('AWS::ECS::Service', {
      DeploymentConfiguration: Match.objectLike({ DeploymentCircuitBreaker: { Enable: true, Rollback: true } }),
    });
    for (const st of statements(t, 'AWS::IAM::Policy')) {
      for (const a of arr(st.Action)) expect(a).not.toMatch(/^\*$|:\*$/);
    }
  });

  test('backstage: encrypted Aurora in isolated subnets, service defined, secret attached', () => {
    const t = Template.fromStack(s.backstage);
    t.hasResourceProperties('AWS::RDS::DBCluster', {
      StorageEncrypted: true,
      DeletionProtection: isProd,
    });
    t.resourceCountIs('AWS::ECS::Service', 1);
    t.resourceCountIs('AWS::SecretsManager::SecretTargetAttachment', 1); // gives the secret its `host` key
  });

  test('stacks deploy to us-east-1 by default', () => {
    for (const st of Object.values(s)) expect(st.region).toBe('us-east-1');
  });

  test('network: endpoints required by IRSA, Pod Identity, AMP and the job table', () => {
    const t = Template.fromStack(s.network);
    const names = JSON.stringify(t.findResources('AWS::EC2::VPCEndpoint'));
    for (const svc of ['.sts', '.eks-auth', '.kms', '.monitoring', '.aps-workspaces', '.dynamodb', '.ecr.api']) {
      expect(names).toContain(svc);
    }
  });

  test('compute: AL2023 node groups, access entries, pod identity', () => {
    const t = Template.fromStack(s.compute);
    const ngs = Object.values(t.findResources('AWS::EKS::Nodegroup')) as any[];
    expect(ngs).toHaveLength(2);
    for (const ng of ngs) {
      expect(ng.Properties.AmiType).toBe('AL2023_x86_64_STANDARD');
      expect(ng.Properties.UpdateConfig).toEqual({ MaxUnavailablePercentage: 33 });
    }
    const cfg = (Object.values(t.findResources('Custom::AWSCDK-EKS-Cluster')) as any[])[0].Properties.Config;
    expect(cfg.accessConfig.authenticationMode).toBe('API_AND_CONFIG_MAP');
    t.hasResourceProperties('AWS::EKS::Addon', { AddonName: 'eks-pod-identity-agent' });
  });

  test('alerting: KMS-encrypted topic', () => {
    const t = Template.fromStack(s.alerting);
    t.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
    t.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
  });

  test('platform api: job table + least-privilege grants the code needs', () => {
    const t = Template.fromStack(s.platformApi);
    t.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TableName: `idp-provision-jobs-${envName}`,
      Replicas: Match.arrayWith([Match.objectLike({
        PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        DeletionProtectionEnabled: isProd,
      })]),
    });
    const sts = statements(t, 'AWS::IAM::Policy');
    const actions = sts.flatMap((st) => arr(st.Action));
    expect(actions).toEqual(expect.arrayContaining(['codebuild:StartBuild', 'ecr:CreateRepository', 'dynamodb:PutItem']));
    expect(actions.some((a: string) => a.startsWith('sqs:'))).toBe(false); // dangling grant removed
    const env = JSON.stringify(t.findResources('AWS::ECS::TaskDefinition'));
    expect(env).toContain('JOB_TABLE_NAME');
    expect(env).not.toContain('JWT_SECRET_KEY');
  });

  test('platform api: alarms notify the topic and gate deployments', () => {
    const t = Template.fromStack(s.platformApi);
    for (const a of Object.values(t.findResources('AWS::CloudWatch::Alarm')) as any[]) {
      expect(a.Properties.AlarmActions?.length).toBeGreaterThan(0);
    }
    t.hasResourceProperties('AWS::ECS::Service', {
      DeploymentConfiguration: Match.objectLike({ Alarms: Match.objectLike({ Enable: true, Rollback: true }) }),
    });
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      LoadBalancerAttributes: Match.arrayWith([
        { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
        { Key: 'access_logs.s3.enabled', Value: 'true' },
      ]),
    });
    t.hasResourceProperties('AWS::ECR::Repository', { ImageTagMutability: 'IMMUTABLE_WITH_EXCLUSION' });
  });

  test('backstage: reachable via internal ALB', () => {
    const t = Template.fromStack(s.backstage);
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal' });
    t.hasResourceProperties('AWS::ECS::Service', {
      LoadBalancers: [Match.objectLike({ ContainerName: 'backstage', ContainerPort: 7007 })],
    });
  });
});

test('unsupported environment names are rejected', () => {
  const app = new cdk.App({ context: { env: 'prd' } });
  expect(() => createIdpStacks(app)).toThrow(/Unsupported env/);
});

test('HTTPS listener with TLS 1.3 policy when a certificate is supplied', () => {
  process.env.CDK_DEFAULT_ACCOUNT = ACCOUNT;
  const app = new cdk.App({
    context: {
      env: 'prod',
      'idp:apiCertificateArn': `arn:aws:acm:${REGION}:${ACCOUNT}:certificate/abc`,
      [`availability-zones:account=${ACCOUNT}:region=${REGION}`]: [`${REGION}a`, `${REGION}b`, `${REGION}c`],
    },
  });
  const t = Template.fromStack(createIdpStacks(app).platformApi);
  t.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
    Protocol: 'HTTPS', SslPolicy: Match.stringLikeRegexp('TLS13'),
  });
});

test('workload template: IRSA role can write its own logs; metrics stay namespace-scoped', () => {
  const s = build('dev');
  const { WorkloadTemplate } = require('../lib/constructs/workload-template');
  new WorkloadTemplate(s.compute, 'Wl', {
    cluster: s.compute.cluster, vpc: s.network.vpc, serviceName: 'payments-api', environment: 'dev',
    size: 'sm', ownerTeam: 'payments-team', costCentre: 'CC-1234', alarmTopic: s.alerting.topic,
  });
  const t = Template.fromStack(s.compute);
  const sts = statements(t, 'AWS::IAM::Policy');
  const logs = sts.find((st) => arr(st.Action).includes('logs:PutLogEvents'));
  expect(logs).toBeDefined();
  expect(logs.Condition).toBeUndefined();
  const metrics = sts.find((st) => arr(st.Action).includes('cloudwatch:PutMetricData'));
  expect(metrics.Condition.StringEquals['cloudwatch:namespace']).toBe('IDP/payments-api');
});

test('prod data stores are retained', () => {
  const s = build('prod');
  Template.fromStack(s.backstage).hasResource('AWS::RDS::DBCluster', {
    DeletionPolicy: 'Retain',
  });
  Template.fromStack(s.observability).hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' });
  Template.fromStack(s.platformApi).hasResource('AWS::DynamoDB::GlobalTable', { DeletionPolicy: 'Retain' });
  Template.fromStack(s.platformApi).hasResource('AWS::Cognito::UserPool', { DeletionPolicy: 'Retain' });
});
