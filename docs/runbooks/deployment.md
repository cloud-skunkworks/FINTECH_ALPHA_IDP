# Runbook — Deployment

**Owner:** Technical Owner (infrastructure) · Service Owner (application) · **Approver for prod:** Platform Owner delegate
**Region:** `us-east-1` · **Related:** [rollback.md](rollback.md), [OWNERSHIP.md](../governance/OWNERSHIP.md)

---

## 1. Pre-deployment checklist

| # | Check | How | Owner |
|---|---|---|---|
| 1 | PR approved by CODEOWNERS | GitHub | Technical |
| 2 | `cdk-plan.yml` green (tsc, synth ×3, OPA, Checkov) | PR checks | Technical |
| 3 | `cdk diff` reviewed — **no `[-]`/`[~] replace` on stateful resources** (Aurora, DynamoDB, Cognito, Secrets, ECR, S3) | PR comment | Technical + Security |
| 4 | Change is reversible, or an ADR documents why not | ADR | Technical |
| 5 | Alert topic has a live subscriber | `aws sns list-subscriptions-by-topic` | Operations |
| 6 | No open SEV1/SEV2 incident | Incident tool | Operations |

## 2. Infrastructure deployment (CDK)

**Standard path — CI:** merge to `main` → `cdk-deploy.yml`: DEV (auto) → UAT (auto) → PROD (Environment approval).
Each deploy passes `$(scripts/resolve-image-tags.sh <env>)` so infrastructure changes **keep the running image tag**.

**Stack order** (dependencies are encoded in CDK; `--all` respects them):

```
IdpNetworkStack → IdpAlertingStack → IdpEksStack → IdpPlatformApiStack → IdpBackstageStack → IdpObservabilityStack
```

**Manual / break-glass** (record in the incident or change ticket first):

```bash
cd cdk && npm ci
```

```bash
cdk diff "*-prod" -c env=prod $(../scripts/resolve-image-tags.sh prod)
```

```bash
cdk deploy IdpEksStack-prod -c env=prod $(../scripts/resolve-image-tags.sh prod) --require-approval broadening
```

Optional context keys: `idp:apiCertificateArn`, `idp:backstageCertificateArn`, `idp:alertEmail`,
`idp:addonVersions` (JSON), `idp:vpcCidr`. See header of `cdk/lib/idp-app.ts`.

## 3. Application deployment (Platform API)

`service-deploy.yml` on push to `main` (paths `platform/api/**`):

1. `pytest` (requirements-dev) → 2. build ARM64 image tagged `<git-sha>` (immutable), SBOM + provenance →
3. Trivy (fails on HIGH/CRITICAL) → 4. `cdk deploy IdpPlatformApiStack-dev --exclusively -c idp:apiImageTag=<sha>` →
5. `smoke-test.sh --env dev` → 6. *(approval)* copy image to prod ECR by digest → diff → deploy → smoke test.

ECS performs a rolling update (min 100% / max 200%). Two automatic rollback guards:
circuit breaker (tasks fail to start/health check) and **deployment alarm** `idp-platform-api-error-rate-<env>`.

## 4. First-time environment (Day 0)

```bash
./scripts/bootstrap.sh --env dev --dry-run
```

```bash
./scripts/bootstrap.sh --env dev
```

Prerequisites not created by CDK: Secrets Manager `/idp/<env>/github-app` (key `token`); CodeBuild projects
`idp-cdk-deploy` and `idp-cdk-destroy`; GitHub OIDC roles `github-actions-idp-{deploy,plan,readonly}`;
ACM certificates for the internal ALB hostnames.

## 5. Post-deployment verification

```bash
./scripts/smoke-test.sh --env <env>
```

| Check | Expected |
|---|---|
| `/healthz`, `/readyz` | 200 / 200 (`dynamodb`, `secrets_manager`, `aws_identity` all `ok`) |
| ECS service events | `has reached a steady state`, no rollback event |
| Alarms | none in `ALARM` for `idp-*-<env>` |
| `kubectl get nodes` | all `Ready`; node group names `*-al2023-*` |

## 6. Special change: AL2023 node-group rotation (RC3, one time)

RC3 renames node groups to `system-al2023-<env>` / `workload-al2023-<env>` (AMI type change forces replacement).
CloudFormation creates the new groups first, then deletes the old ones; EKS cordons and drains old nodes.
**Before prod:** confirm every workload has a PodDisruptionBudget and ≥ 2 replicas, and run the deploy in a
change window. Watch `kubectl get nodes -w` and `kubectl get pods -A | grep -v Running`.

## 7. Local verification (no AWS account)

```bash
cd cdk && npx jest
```

```bash
scripts/local-smoke/run.sh
```
