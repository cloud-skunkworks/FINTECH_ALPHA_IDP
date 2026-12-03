# Runbook — Troubleshooting

**Owner:** Operations Owner (on-call) · **Escalation:** see [OWNERSHIP.md §5](../governance/OWNERSHIP.md#5-escalation)
**Related:** [monitoring.md](monitoring.md), [rollback.md](rollback.md), [cdk-failures.md](cdk-failures.md), [irsa-debugging.md](irsa-debugging.md)

Start every investigation with: *what changed?* — recent deploys (`gh run list` / ECS service events) and drift.

---

## 1. Triage

```bash
./scripts/smoke-test.sh --env <env>
```

```bash
curl -s https://<api-host>/readyz | jq
```

`/readyz` reports each dependency (`aws_identity`, `dynamodb`, `secrets_manager`). The failing key tells you where to look.

## 2. Platform API returning 5xx / unhealthy targets

| Check | Command | Likely cause → fix |
|---|---|---|
| Recent deployment? | `aws ecs describe-services … --query 'services[0].events[:10]'` | Bad release → [rollback.md §3](rollback.md) |
| Task crash loop | `aws ecs list-tasks --desired-status STOPPED` then `describe-tasks` → `stoppedReason` | `CannotPullContainerError`: tag missing in ECR or ECR endpoint/IAM; `OutOfMemory`: raise task memory |
| `/readyz` dynamodb=error | `aws dynamodb describe-table --table-name idp-provision-jobs-<env>` | Table missing / `JOB_TABLE_NAME` mismatch / IAM |
| `/readyz` secrets_manager=error | `aws secretsmanager describe-secret --secret-id /idp/<env>/platform-api` | Secret deleted or VPC endpoint/DNS issue |
| Read-only FS errors in logs | Logs Insights `filter @message like /Read-only file system/` | Code writing outside `/tmp` — fix code, don't disable `readonlyRootFilesystem` |

## 3. High latency

1. Dashboard: is latency correlated with request rate (scaling lag) or flat (dependency)?
2. Throttles on the job table? (dashboard widget "throttles & system errors").
3. AWS SDK retries: look for `aws.*` log events with long `duration_ms`; adaptive retry mode backs off under throttling by design.
4. CPU > 60% sustained → autoscaling should add tasks; check `maxCapacity` is not reached.

## 4. Provisioning jobs stuck or failing

| Status | Meaning | Action |
|---|---|---|
| `PENDING` > 5 min | Background task never ran (task restarted mid-request) | Re-submit; job is idempotent per `job_id` |
| `PLANNING` > 30 min | CodeBuild running/stuck | `aws codebuild batch-get-builds` for `idp-cdk-deploy`; check build logs |
| `FAILED` with `AccessDeniedException … codebuild:StartBuild` | Task role lacks permission or project name differs | Project names must match `CODEBUILD_*_PROJECT` env |
| `FAILED` `ResourceNotFoundException` | CodeBuild project not created | Prerequisite — see [deployment.md §4](deployment.md) |

## 5. Backstage unreachable

Backstage is served by an **internal** ALB (`BackstageAlbDns` output). From inside the VPC/VPN:

```bash
curl -sk https://<backstage-host>/healthcheck
```

Target unhealthy → check container logs `/ecs/idp-backstage-<env>`; DB auth errors → verify `/idp/<env>/backstage-db`
has `host`, `username` and `password` keys and Aurora is `available`.

## 6. EKS

| Symptom | Check | Fix |
|---|---|---|
| `kubectl` "Unauthorized" | `aws eks list-access-entries --cluster-name idp-eks-<env>` | Add an access entry (preferred) or aws-auth mapping; prod endpoint is private — use VPN |
| Nodes `NotReady` after RC3 | `kubectl describe node` | During AL2023 rotation old nodes drain — expected; new nodes must join within 10 min |
| Pods can't assume role | [irsa-debugging.md](irsa-debugging.md) | Check STS VPC endpoint and ServiceAccount annotation |
| Add-on `DEGRADED` | `aws eks describe-addon --cluster-name … --addon-name …` | Pin a compatible version via `idp:addonVersions` |

## 7. CDK / CloudFormation

See [cdk-failures.md](cdk-failures.md). RC3-specific:

- `Cannot update cluster encryption configuration` → someone added `secretsEncryptionKey` to the existing cluster; remove it (ADR-004).
- `Cannot fallback authenticationMode` → do not revert `authenticationMode`; it is one-way.
- `Export … cannot be deleted as it is in use` → deploy consumers first, or keep the export one more release.

## 8. Alerts not arriving

1. `aws sns list-subscriptions-by-topic --topic-arn <IdpAlertTopicArn-env>` — is anyone subscribed/confirmed?
2. Alarm history: `aws cloudwatch describe-alarm-history --alarm-name <name>` — look for `Failed to execute action`.
3. KMS: the topic key policy must allow `cloudwatch.amazonaws.com` (defined in `alerting-stack.ts`).
