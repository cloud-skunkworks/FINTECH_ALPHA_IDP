// TOGAF: Application Architecture Domain — Provisioning API
// Owner: Service (Platform API team). Security approves Cognito, IAM and listener/TLS changes.
// Owns the FastAPI service, its Cognito auth pool, job-state table, ALB, and service alarms.
// Auditors: Cognito MFA/password policy, task-role permissions, TLS policy and ALB access logs
//           are defined here.

import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecs_patterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

export interface PlatformApiStackProps extends cdk.StackProps {
  environment: string;
  vpc: ec2.Vpc;
  cluster: eks.Cluster;
  /** Alert topic (IdpAlertingStack). All alarms in this stack notify it. */
  alarmTopic: sns.ITopic;
}

/** CodeBuild projects the API starts (pre-requisites — see docs/runbooks/deployment.md). */
export const CODEBUILD_DEPLOY_PROJECT = 'idp-cdk-deploy';
export const CODEBUILD_DESTROY_PROJECT = 'idp-cdk-destroy';

export class PlatformApiStack extends cdk.Stack {
  public readonly ecrRepository: ecr.Repository;
  public readonly service: ecs.FargateService;
  public readonly loadBalancer: elbv2.IApplicationLoadBalancer;
  public readonly jobTable: dynamodb.TableV2;

  constructor(scope: Construct, id: string, props: PlatformApiStackProps) {
    super(scope, id, props);

    const { environment, vpc, cluster, alarmTopic } = props;
    const isProd = environment === 'prod';
    const retainInProd = isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;
    const alarmAction = new cwActions.SnsAction(alarmTopic);

    // ── Container registry ───────────────────────────────────────────────────
    // Release tags (git SHA / semver) are immutable so a deployed digest can never be overwritten;
    // only the moving `latest` convenience tag stays mutable.
    this.ecrRepository = new ecr.Repository(this, 'ApiRepository', {
      repositoryName: `idp-platform-api-${environment}`,
      imageScanOnPush: true,
      imageTagMutability: ecr.TagMutability.IMMUTABLE_WITH_EXCLUSION,
      imageTagMutabilityExclusionFilters: [ecr.ImageTagMutabilityExclusionFilter.wildcard('latest')],
      removalPolicy: retainInProd,
      lifecycleRules: [
        { description: 'Remove untagged after 7 days', maxImageAge: cdk.Duration.days(7), tagStatus: ecr.TagStatus.UNTAGGED },
        // Keeps enough SHA-tagged images to roll back across ~50 releases.
        { description: 'Keep last 50 images', maxImageCount: 50, tagStatus: ecr.TagStatus.ANY },
      ],
    });

    // ── Job state (previously referenced by the API but never provisioned) ───
    this.jobTable = new dynamodb.TableV2(this, 'JobTable', {
      tableName: `idp-provision-jobs-${environment}`,
      partitionKey: { name: 'job_id', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: isProd,
      removalPolicy: retainInProd,
      timeToLiveAttribute: 'expires_at',
    });

    // ── Identity (Cognito) ───────────────────────────────────────────────────
    // Self-sign-up disabled; MFA REQUIRED. Auditors: passwordPolicy + threat protection below.
    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `idp-platform-${environment}`,
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      standardAttributes: {
        email: { required: true, mutable: false },
        fullname: { required: true, mutable: true },
      },
      passwordPolicy: {
        minLength: 14,
        requireDigits: true,
        requireLowercase: true,
        requireUppercase: true,
        requireSymbols: true,
        tempPasswordValidity: cdk.Duration.days(3),
      },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { sms: false, otp: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      featurePlan: cognito.FeaturePlan.PLUS,
      standardThreatProtectionMode: cognito.StandardThreatProtectionMode.FULL_FUNCTION,
      deletionProtection: isProd,
      removalPolicy: retainInProd,
    });

    // Client-credentials flow needs a hosted-UI domain for the /oauth2/token endpoint.
    userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `idp-platform-${environment}-${this.account}` },
    });

    const scopes = {
      provision: { scopeName: 'provision', scopeDescription: 'Submit provisioning requests' },
      read: { scopeName: 'read', scopeDescription: 'Read catalog and job status' },
      destroy: { scopeName: 'destroy', scopeDescription: 'Destroy provisioned resources' },
    };
    const resourceServer = userPool.addResourceServer('ApiResourceServer', {
      identifier: 'idp-api',
      scopes: Object.values(scopes),
    });

    const userPoolClient = userPool.addClient('ApiClient', {
      userPoolClientName: `idp-platform-api-${environment}`,
      generateSecret: true,
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [
          cognito.OAuthScope.resourceServer(resourceServer, scopes.provision),
          cognito.OAuthScope.resourceServer(resourceServer, scopes.read),
        ],
      },
      refreshTokenValidity: cdk.Duration.days(1),
      accessTokenValidity: cdk.Duration.minutes(60),
      idTokenValidity: cdk.Duration.minutes(60),
    });

    // Secrets Manager holds the Cognito identifiers. (The legacy generated `jwt_secret_key` field is
    // retained to avoid regenerating the secret but is no longer injected — the API never used it.)
    const apiSecret = new secretsmanager.Secret(this, 'ApiSecret', {
      secretName: `/idp/${environment}/platform-api`,
      description: 'IDP Platform API secrets',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          cognito_user_pool_id: userPool.userPoolId,
          cognito_client_id: userPoolClient.userPoolClientId,
        }),
        generateStringKey: 'jwt_secret_key',
        excludePunctuation: false,
        passwordLength: 32,
      },
      removalPolicy: retainInProd,
    });

    const ecsCluster = new ecs.Cluster(this, 'EcsCluster', {
      clusterName: `idp-platform-${environment}`,
      vpc,
      containerInsightsV2: ecs.ContainerInsights.ENHANCED,
      enableFargateCapacityProviders: true,
    });

    // ── IAM: task role (what the running container may do) ───────────────────
    const taskRole = new iam.Role(this, 'TaskRole', {
      roleName: `idp-platform-api-task-${environment}`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });
    apiSecret.grantRead(taskRole);
    this.jobTable.grantReadWriteData(taskRole);

    taskRole.addToPolicy(new iam.PolicyStatement({
      sid: 'DescribeCluster',
      actions: ['eks:DescribeCluster'],
      resources: [cluster.clusterArn],
    }));
    // The API starts the deploy/destroy pipelines; scoped to exactly those two projects.
    taskRole.addToPolicy(new iam.PolicyStatement({
      sid: 'StartProvisioningBuilds',
      actions: ['codebuild:StartBuild'],
      resources: [CODEBUILD_DEPLOY_PROJECT, CODEBUILD_DESTROY_PROJECT].map(
        (p) => `arn:${this.partition}:codebuild:${this.region}:${this.account}:project/${p}`,
      ),
    }));
    // Pre-creates the workload ECR repo (`<service>-<env>`) so developers can push immediately.
    taskRole.addToPolicy(new iam.PolicyStatement({
      sid: 'PrecreateWorkloadRepos',
      actions: ['ecr:DescribeRepositories', 'ecr:CreateRepository', 'ecr:TagResource'],
      resources: [`arn:${this.partition}:ecr:${this.region}:${this.account}:repository/*-${environment}`],
    }));

    // ── IAM: execution role (what ECS needs to start the task) ───────────────
    const executionRole = new iam.Role(this, 'ExecutionRole', {
      roleName: `idp-platform-api-exec-${environment}`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
      ],
    });
    this.ecrRepository.grantPull(executionRole);
    apiSecret.grantRead(executionRole);

    const logGroup = new logs.LogGroup(this, 'ApiLogGroup', {
      logGroupName: `/ecs/idp-platform-api-${environment}`,
      retention: isProd ? logs.RetentionDays.SIX_MONTHS : logs.RetentionDays.ONE_WEEK,
      removalPolicy: retainInProd,
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'ApiTaskDef', {
      family: `idp-platform-api-${environment}`,
      cpu: isProd ? 1024 : 256,
      memoryLimitMiB: isProd ? 2048 : 512,
      taskRole,
      executionRole,
      runtimePlatform: {
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
        cpuArchitecture: ecs.CpuArchitecture.ARM64, // Graviton — ~20% lower cost vs x86
      },
      // Writable scratch space so the root filesystem can stay read-only.
      volumes: [{ name: 'tmp' }],
    });

    // Image tag: CI passes the immutable git SHA (`-c idp:apiImageTag=<sha>`); `latest` is only the
    // bootstrap default. Rolling back = redeploying a previous SHA (docs/runbooks/rollback.md).
    const imageTag = (this.node.tryGetContext('idp:apiImageTag') as string | undefined) ?? 'latest';

    const container = taskDefinition.addContainer('Api', {
      containerName: 'idp-platform-api',
      image: ecs.ContainerImage.fromEcrRepository(this.ecrRepository, imageTag),
      portMappings: [{ containerPort: 8000, protocol: ecs.Protocol.TCP }],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'api',
        logGroup,
        mode: ecs.AwsLogDriverMode.NON_BLOCKING, // log back-pressure must never stall requests
        maxBufferSize: cdk.Size.mebibytes(25),
      }),
      environment: {
        ENVIRONMENT: environment,
        AWS_REGION: this.region,
        PORT: '8000',
        LOG_LEVEL: isProd ? 'INFO' : 'DEBUG',
        JOB_TABLE_NAME: this.jobTable.tableName,
        CODEBUILD_DEPLOY_PROJECT,
        CODEBUILD_DESTROY_PROJECT,
        // uvicorn reads WEB_CONCURRENCY; ~2 workers per vCPU.
        WEB_CONCURRENCY: isProd ? '2' : '1',
      },
      // Secrets are injected at task start — never appear in CloudFormation or task logs.
      secrets: {
        COGNITO_USER_POOL_ID: ecs.Secret.fromSecretsManager(apiSecret, 'cognito_user_pool_id'),
        COGNITO_CLIENT_ID: ecs.Secret.fromSecretsManager(apiSecret, 'cognito_client_id'),
      },
      healthCheck: {
        command: ['CMD-SHELL', 'curl -f http://localhost:8000/healthz || exit 1'],
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        retries: 3,
        startPeriod: cdk.Duration.seconds(15),
      },
      readonlyRootFilesystem: true,
      user: '1000', // Non-root
      stopTimeout: cdk.Duration.seconds(30), // graceful drain of in-flight requests
      linuxParameters: new ecs.LinuxParameters(this, 'ApiLinuxParams', { initProcessEnabled: true }),
    });
    container.addMountPoints({ containerPath: '/tmp', sourceVolume: 'tmp', readOnly: false });

    // ── Load balancer ────────────────────────────────────────────────────────
    // Internal ALB — never internet-facing. HTTPS (TLS 1.3 policy) when an ACM certificate is
    // supplied via `-c idp:apiCertificateArn=...`; HTTP is then redirected. Prod without a
    // certificate synthesizes with a warning and must be remediated before go-live.
    const certArn = this.node.tryGetContext('idp:apiCertificateArn') as string | undefined;
    if (!certArn && isProd) {
      cdk.Annotations.of(this).addWarning('Platform API ALB has no HTTPS listener (set context idp:apiCertificateArn).');
    }
    const tls = certArn
      ? {
          certificate: acm.Certificate.fromCertificateArn(this, 'ApiCert', certArn),
          protocol: elbv2.ApplicationProtocol.HTTPS,
          redirectHTTP: true,
          sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
        }
      : {};

    const albFargate = new ecs_patterns.ApplicationLoadBalancedFargateService(this, 'ApiService', {
      cluster: ecsCluster,
      taskDefinition,
      serviceName: `idp-platform-api-${environment}`,
      desiredCount: isProd ? 3 : 1,
      publicLoadBalancer: false,
      assignPublicIp: false,
      taskSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      healthCheckGracePeriod: cdk.Duration.seconds(30),
      propagateTags: ecs.PropagatedTagSource.SERVICE,
      enableECSManagedTags: true,
      ...tls,
      capacityProviderStrategies: isProd
        ? [
            { capacityProvider: 'FARGATE', weight: 1, base: 2 },
            { capacityProvider: 'FARGATE_SPOT', weight: 4 },
          ]
        : [{ capacityProvider: 'FARGATE_SPOT', weight: 1 }],
    });

    this.service = albFargate.service;
    this.loadBalancer = albFargate.loadBalancer;

    albFargate.targetGroup.configureHealthCheck({
      path: '/healthz',
      healthyHttpCodes: '200',
      interval: cdk.Duration.seconds(15),
      healthyThresholdCount: 2,
      unhealthyThresholdCount: 3,
    });
    albFargate.targetGroup.setAttribute('deregistration_delay.timeout_seconds', '30');

    // ALB hardening: drop malformed headers (request smuggling), deletion protection in prod,
    // and access logs for PCI-DSS 10.x request audit.
    albFargate.loadBalancer.setAttribute('routing.http.drop_invalid_header_fields.enabled', 'true');
    albFargate.loadBalancer.setAttribute('deletion_protection.enabled', String(isProd));
    const albLogs = new s3.Bucket(this, 'AlbAccessLogs', {
      encryption: s3.BucketEncryption.S3_MANAGED, // ALB log delivery supports SSE-S3 only
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: false,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: cdk.Duration.days(isProd ? 400 : 30) }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    albFargate.loadBalancer.logAccessLogs(albLogs, 'platform-api');

    // ── Scaling ──────────────────────────────────────────────────────────────
    const scaling = albFargate.service.autoScaleTaskCount({
      minCapacity: isProd ? 3 : 1,
      maxCapacity: isProd ? 20 : 4,
    });
    scaling.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: 60,
      scaleInCooldown: cdk.Duration.seconds(60),
      scaleOutCooldown: cdk.Duration.seconds(30),
    });
    scaling.scaleOnRequestCount('RequestScaling', {
      requestsPerTarget: 1000,
      targetGroup: albFargate.targetGroup,
      scaleInCooldown: cdk.Duration.seconds(60),
      scaleOutCooldown: cdk.Duration.seconds(30),
    });

    // ── Alarms (all notify the alert topic) ──────────────────────────────────
    const errorRateAlarmName = `idp-platform-api-error-rate-${environment}`;
    const errorRateAlarm = new cloudwatch.Alarm(this, 'ErrorRateAlarm', {
      alarmName: errorRateAlarmName,
      alarmDescription: 'Target 5xx count > 10 in two consecutive 5-minute periods — alerts on-call',
      metric: albFargate.loadBalancer.metrics.httpCodeTarget(
        elbv2.HttpCodeTarget.TARGET_5XX_COUNT,
        { period: cdk.Duration.minutes(5), statistic: 'Sum' },
      ),
      threshold: 10,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const latencyAlarm = new cloudwatch.Alarm(this, 'LatencyAlarm', {
      alarmName: `idp-platform-api-latency-p99-${environment}`,
      alarmDescription: 'p99 latency > 2s over two 5-minute periods — alerts on-call',
      metric: albFargate.loadBalancer.metrics.targetResponseTime({
        period: cdk.Duration.minutes(5),
        statistic: 'p99',
      }),
      threshold: 2,
      evaluationPeriods: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const unhealthyHostsAlarm = new cloudwatch.Alarm(this, 'UnhealthyHostsAlarm', {
      alarmName: `idp-platform-api-unhealthy-hosts-${environment}`,
      alarmDescription: 'At least one API target failing ALB health checks for 3 minutes',
      metric: albFargate.targetGroup.metrics.unhealthyHostCount({ period: cdk.Duration.minutes(1), statistic: 'Maximum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 3,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    for (const alarm of [errorRateAlarm, latencyAlarm, unhealthyHostsAlarm]) {
      alarm.addAlarmAction(alarmAction);
      alarm.addOkAction(alarmAction);
    }

    // ECS deployment alarms: a rollout that trips the 5xx alarm is rolled back automatically
    // (complements the circuit breaker, which only catches tasks that fail to start).
    // The literal name (not the alarm's token) avoids a service <-> alarm reference cycle.
    albFargate.service.enableDeploymentAlarms([errorRateAlarmName], {
      behavior: ecs.AlarmBehavior.ROLLBACK_ON_ALARM,
    });
    albFargate.service.node.addDependency(errorRateAlarm);

    // ── Outputs ──────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'EcrRepositoryUri', {
      value: this.ecrRepository.repositoryUri,
      exportName: `IdpApiEcrUri-${environment}`,
    });
    new cdk.CfnOutput(this, 'UserPoolId', {
      value: userPool.userPoolId,
      exportName: `IdpCognitoUserPoolId-${environment}`,
    });
    new cdk.CfnOutput(this, 'ApiSecretArn', {
      value: apiSecret.secretArn,
      exportName: `IdpApiSecretArn-${environment}`,
    });
    new cdk.CfnOutput(this, 'JobTableName', { value: this.jobTable.tableName });
    new cdk.CfnOutput(this, 'ApiImageTag', { value: imageTag });
  }
}
