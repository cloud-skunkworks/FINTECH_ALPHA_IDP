// IDP Platform — CDK application wiring.
//
// Stack deployment order follows TOGAF architecture domain dependencies:
//
//   TECHNOLOGY DOMAIN               APPLICATION DOMAIN          INFORMATION DOMAIN
//   ──────────────────────────      ────────────────────────    ─────────────────────────
//   IdpNetworkStack ─┬─► IdpEksStack ─► IdpPlatformApiStack ─┐
//                    │                                       ├─► IdpObservabilityStack
//                    ├─► IdpBackstageStack                   │
//   IdpAlertingStack ┴───────────────────────────────────────┘   (alarm fan-out, all stacks)
//
// Deploy one environment (primary region: us-east-1):
//   cdk deploy --all -c env=dev
//   cdk deploy --all -c env=prod    # requires GitHub Environment approval gate
//
// Preview changes:
//   cdk diff --all -c env=dev
//
// Optional context keys (all have safe defaults):
//   idp:vpcCidr             VPC CIDR                         (default 10.0.0.0/16)
//   idp:addonVersions       EKS add-on version pins (JSON)   (warn in prod when unset)
//   idp:apiImageTag         Platform API image tag            (default latest)
//   idp:backstageImageTag   Backstage image tag               (default latest)
//   idp:apiCertificateArn   ACM cert for API HTTPS listener   (warn in prod when unset)
//   idp:backstageCertificateArn  ACM cert for Backstage HTTPS listener
//   idp:alertEmail          Email subscribed to the alert topic

import * as cdk from 'aws-cdk-lib';

// ── TOGAF: Technology Architecture Domain ─────────────────────────────────────
import { NetworkStack } from './domains/technology/network-stack';
import { ComputeStack } from './domains/technology/compute-stack';

// ── TOGAF: Application Architecture Domain ────────────────────────────────────
import { PlatformApiStack } from './domains/application/platform-api-stack';
import { BackstageStack } from './domains/application/backstage-stack';

// ── TOGAF: Information Architecture Domain (Data / Observability) ─────────────
import { ObservabilityStack } from './domains/data/observability-stack';
import { AlertingStack } from './domains/data/alerting-stack';

export const SUPPORTED_ENVIRONMENTS = ['dev', 'uat', 'prod'] as const;
export type IdpEnvironment = (typeof SUPPORTED_ENVIRONMENTS)[number];

/** Primary region. Override with CDK_REGION only for DR rehearsals in the secondary region. */
export const DEFAULT_REGION = 'us-east-1';

export interface IdpStacks {
  network: NetworkStack;
  alerting: AlertingStack;
  compute: ComputeStack;
  platformApi: PlatformApiStack;
  backstage: BackstageStack;
  observability: ObservabilityStack;
}

/** Creates every stack for the environment named by context `env` (default dev). */
export function createIdpStacks(app: cdk.App): IdpStacks {
  const targetEnv = (app.node.tryGetContext('env') ?? 'dev') as string;
  if (!(SUPPORTED_ENVIRONMENTS as readonly string[]).includes(targetEnv)) {
    // Fail fast: a typo such as `-c env=prd` must never synthesize a new, untagged environment.
    throw new Error(`Unsupported env "${targetEnv}". Expected one of: ${SUPPORTED_ENVIRONMENTS.join(', ')}`);
  }

  // Account and region come from the environment — never hardcoded.
  // Set CDK_ACCOUNT_DEV / CDK_ACCOUNT_UAT / CDK_ACCOUNT_PROD in your shell or CI.
  const env: cdk.Environment = {
    account: process.env[`CDK_ACCOUNT_${targetEnv.toUpperCase()}`] ?? process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_REGION ?? DEFAULT_REGION,
  };

  const costCentre = process.env.COST_CENTRE ?? 'CC-0001';

  // Mandatory tags applied to every resource (also enforced by policy/rego + tagging SCP).
  const commonTags: Record<string, string> = {
    Project: 'idp-platform',
    Environment: targetEnv,
    Owner: 'platform-engineering',
    ManagedBy: 'aws-cdk',
    CostCentre: costCentre,
    DataClassification: 'confidential',
  };

  const base = { env, environment: targetEnv, tags: commonTags };

  // ── TECHNOLOGY: Network (shared dependency for everything else) ──────────────
  const networkStack = new NetworkStack(app, `IdpNetworkStack-${targetEnv}`, base);

  // ── INFORMATION: Alerting (no dependencies; consumed by every other stack) ───
  const alertingStack = new AlertingStack(app, `IdpAlertingStack-${targetEnv}`, base);

  // ── TECHNOLOGY: Compute (EKS) ───────────────────────────────────────────────
  const computeStack = new ComputeStack(app, `IdpEksStack-${targetEnv}`, {
    ...base,
    vpc: networkStack.vpc,
  });
  computeStack.addStackDependency(networkStack);

  // ── APPLICATION: Provisioning API ───────────────────────────────────────────
  const platformApiStack = new PlatformApiStack(app, `IdpPlatformApiStack-${targetEnv}`, {
    ...base,
    vpc: networkStack.vpc,
    cluster: computeStack.cluster,
    alarmTopic: alertingStack.topic,
  });
  platformApiStack.addStackDependency(computeStack);
  platformApiStack.addStackDependency(alertingStack);

  // ── APPLICATION: Developer Portal (Backstage) ───────────────────────────────
  const backstageStack = new BackstageStack(app, `IdpBackstageStack-${targetEnv}`, {
    ...base,
    vpc: networkStack.vpc,
    alarmTopic: alertingStack.topic,
  });
  backstageStack.addStackDependency(networkStack);
  backstageStack.addStackDependency(alertingStack);

  // ── INFORMATION: Observability ──────────────────────────────────────────────
  const observabilityStack = new ObservabilityStack(app, `IdpObservabilityStack-${targetEnv}`, {
    ...base,
    vpc: networkStack.vpc,
    eksClusterName: computeStack.cluster.clusterName,
    oidcProviderArn: computeStack.cluster.openIdConnectProvider.openIdConnectProviderArn,
    apiLoadBalancer: platformApiStack.loadBalancer,
    jobTableName: platformApiStack.jobTable.tableName,
  });
  observabilityStack.addStackDependency(computeStack);
  observabilityStack.addStackDependency(platformApiStack);

  // App-level safety net so constructs created outside a stack's `tags` prop are still tagged.
  for (const [k, v] of Object.entries(commonTags)) cdk.Tags.of(app).add(k, v);

  return {
    network: networkStack,
    alerting: alertingStack,
    compute: computeStack,
    platformApi: platformApiStack,
    backstage: backstageStack,
    observability: observabilityStack,
  };
}
