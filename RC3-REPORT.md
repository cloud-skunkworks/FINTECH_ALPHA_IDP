# RC3 Refactor Report — AWS / us-east-1 Best-Practice Alignment

**Date:** 2026-12-02
**Commit:** `447bac3` on `main` (also on `claude/busy-franklin-2zro8x`)
**Status:** **Merged to `main` 2026-12-03.** ADR-005 signed off 2026-12-03.
**Prepared for:**
- Platform Owner
- Technical Owner
- Security Owner
- Operations Owner

---

## 1. Executive summary

The IDP was refactored to current AWS CDK v2 and EKS practice, and to `us-east-1` as its default region. Functionality is preserved. The catalog, provisioning, status and destroy APIs, and the Backstage templates, behave as before. No stateful resource is replaced.

**Most valuable changes:**

1. **Removed an upgrade blocker.** EKS node groups ran AL2 AMIs, which cannot run Kubernetes 1.33+. They now use AL2023, with a surge rotation.
2. **Closed real defects:**
   - Workload pods could never write logs: an IAM condition key that CloudWatch Logs never supplies made every write fail.
   - The Platform API role granted access to an SQS queue that did not exist, and was missing `codebuild:StartBuild` scoping and DynamoDB grants.
   - The prod deploy list was missing `-c env=prod`.
   - `bootstrap.sh` ran steps out of order.
   - The service pipeline called a CodeDeploy group that does not exist.
3. **Safer releases.** Images are now immutable git-SHA tags; `:latest` is gone. ECS rolls back automatically on a 5xx alarm. Prod images are promoted by digest. Rollback is a one-click workflow input. Infrastructure deploys keep the running image tag.
4. **Resiliency and scale:**
   - VPC endpoints for STS, EKS Auth, KMS, CloudWatch, AMP and DynamoDB.
   - Adaptive AWS SDK retries and a shared client pool.
   - Uvicorn workers sized to the task's vCPU.
   - Graceful shutdown.
   - Point-in-time recovery on the job table.
   - Alarms for all critical paths, routed to one KMS-encrypted SNS topic per environment.
5. **Governance.** Documentation now follows TOGAF, with an explicit RACI across Platform, Service, Technical, Operations and Security owners. There are new runbooks for deployment, rollback, DR, monitoring and troubleshooting, plus ADR-004 and ADR-005.

**Still open:**

- ADR-005 (region / PIPEDA residency): **signed off 2026-12-03.** Before the first prod deploy, still confirm where existing environments live (R-1).

## 2. Architecture findings (before → after)

| # | Area | Finding (before) | Severity | Action (RC3) |
|---|---|---|---|---|
| F1 | EKS compute | Node groups defaulted to `AL2_x86_64`. AL2 has no AMIs for Kubernetes ≥ 1.33. | High | AL2023 node groups, renamed for create-before-delete, 33% max unavailable |
| F2 | EKS access | `aws-auth` ConfigMap was the only way in (lock-out risk) | High | `API_AND_CONFIG_MAP` access entries (ADR-004) |
| F3 | IAM bug | Workload role put the `logs:*` actions under a `cloudwatch:namespace` condition, so every log write was denied | High | Split the statement; `logGroup.grantWrite` |
| F4 | IAM | API role allowed access to an SQS queue that does not exist. CodeBuild/DynamoDB/ECR permissions were missing or too broad. | Medium | Least-privilege grants scoped to named projects, the table and `*-<env>` repositories |
| F5 | Release | Mutable `:latest` image; deploy step used a non-existent CodeDeploy group | High | Immutable SHA tags, ECS deployment alarm rollback, digest promotion, rollback input |
| F6 | Release | `cdk deploy` of infrastructure could reset the running image | Medium | `scripts/resolve-image-tags.sh` keeps the running tags |
| F7 | Network | No STS, EKS Auth, KMS, CloudWatch, AMP or DynamoDB endpoints, so that traffic went through NAT | Medium | Interface endpoints plus a DynamoDB gateway endpoint |
| F8 | Data | Job table had no PITR or TTL; it was named in code but not owned by the stack | Medium | `TableV2` with PITR, prod deletion protection and TTL, owned by the API stack |
| F9 | Observability | No alarm routing. No DynamoDB dashboard widgets. Backstage had no health alarm. | Medium | `IdpAlertingStack` (KMS SNS); alarms send OK and ALARM; dashboard widgets |
| F10 | Edge | ALBs: HTTP only, no access logs, invalid headers accepted. Backstage had no load balancer. | Medium | HTTPS (TLS 1.3 policy) when a certificate is supplied, header drop, access logs, prod deletion protection, Backstage internal ALB |
| F11 | App runtime | 4 hard-coded workers on a small task; boto3 clients created per request; no retry policy | Medium | `WEB_CONCURRENCY`, cached clients, adaptive retries and timeouts, 25 s graceful shutdown |
| F12 | Supply chain | Image built without SBOM or provenance; Slack action syntax deprecated; workflow inputs interpolated into shell | Medium | SBOM + provenance, Trivy gate, Slack action v2, inputs passed through env with validation |
| F13 | Cognito / ECR | No prod deletion protection; user-existence errors leaked | Low | Prod deletion protection; `preventUserExistenceErrors`; token revocation |
| F14 | Region | Mixed `ca-central-1` defaults | Info | `us-east-1` default; `CDK_REGION` override (ADR-005) |

**Open gaps** (detailed in [overview.md §7](docs/architecture/overview.md)):

| Gap | Description |
|---|---|
| G1 | EKS Secrets KMS envelope encryption |
| G2 | `aws-eks-v2` |
| G3 | CodeBuild projects not defined in CDK |
| G4 | No per-team ownership check on status/destroy |
| G5 | Customer-managed KMS keys for logs, S3 and DynamoDB |
| G6 | WAF |
| G7 | Unpinned add-ons |
| G8 | Ops Agent still reads CodeDeploy |

## 3. Change log (by domain)

**CDK:**

| File | Changes |
|---|---|
| `idp-app.ts` | Region default, environment validation, standard tags, Alerting stack wiring |
| `alerting-stack.ts` | New |
| `network-stack.ts` | Endpoint table and 6 new endpoints. Existing logical IDs are kept. |
| `compute-stack.ts` | Access entries, AL2023 node groups, Pod Identity add-on |
| `platform-api-stack.ts` | Job table, least-privilege IAM, ECR immutability, ALB hardening/HTTPS, alarms, deployment alarms, Container Insights enhanced, context image tag |
| `backstage-stack.ts` | Internal ALB, alarm, Aurora Performance Insights / maintenance window, image tag |
| `observability-stack.ts` | DynamoDB widgets, archive lifecycle |
| `workload-template.ts` | Logs IAM fix; optional alarm topic |

**API (Python):**

- `aws_client.py`: botocore `Config` and cached factory.
- Routers use dependency injection.
- CodeBuild project names come from the environment.
- Region defaults changed.
- `requirements-dev.txt` split out.
- Dockerfile worker and shutdown settings.

**Agents:** model name is configurable with `IDP_AGENT_MODEL`; region default changed.

**Workflows:**

- `service-deploy.yml` rewritten.
- `cdk-deploy.yml`, `cdk-plan.yml` and `drift-detect.yml`: region, Slack v2, image-tag preservation, input validation, prod `-c env=prod` fix.

**Scripts:**

- New: `resolve-image-tags.sh`, `local-smoke/`.
- `bootstrap.sh` order fixed and Alerting stack added.
- `smoke-test.sh` region default.

**Docs:**

- New: `governance/OWNERSHIP.md`; runbooks for deployment, rollback, DR, monitoring and troubleshooting; ADR-004 and ADR-005; this report.
- Rewritten: `architecture/overview.md` (TOGAF).
- Updated: QUICKSTART (ownership table), README (ADR and documentation index), CODEOWNERS, CHANGELOG, SMOKE-TEST-REPORT.

**Deployment impact.** This compares synthesized CloudFormation for the base and the new prod templates.

- **Replaced:**
  - The 2 EKS node groups (intended)
  - The ECS task definition (new revision; normal)
- **Updated in place:**
  - EKS cluster: `accessConfig` only
  - ALB attributes
  - ECR repositories
  - Aurora
  - Cognito
- **Created:**
  - Alerting stack
  - Job table
  - 6 endpoints
  - Backstage ALB
  - Alarms
  - Access-log buckets
- **Not changed:**
  - No stateful resource is replaced or deleted.
  - No CloudFormation export is removed.

## 4. Risks

| ID | Risk | Likelihood | Impact | Mitigation | Owner |
|---|---|---|---|---|---|
| R-1 | **Region default change.** A prod deploy run under the new default creates a *new* stack set in `us-east-1` rather than updating `ca-central-1`, and the data does not move with it. | Medium | High | Confirm where existing environments live before the first run. Pin with `CDK_REGION`. (ADR-005 signed off.) | Technical + Security |
| R-2 | **PIPEDA residency.** Canadian personal information processed in `us-east-1`. | Medium | High | **Accepted.** ADR-005 signed off 2026-12-03 | Security |
| R-3 | DR prerequisites (ECR replication, Aurora snapshot copy, Secrets replicas) are not automated, so the realistic regional RTO is ≥ 24 h. | High | Medium | DR runbook §5 backlog | Operations |
| R-4 | AL2023 node rotation disrupts workloads that lack PodDisruptionBudgets or have only 1 replica. | Medium | Medium | Change window; check PDBs (deployment runbook §6) | Operations + Service |
| R-5 | `authenticationMode` change is one-way. | Low | Medium | Reviewed in ADR-004 | Technical |
| R-6 | The new deployment alarm can roll back a healthy release during unrelated 5xx noise. | Low | Low | Threshold of 10 per 5 min over 2 periods; tune per monitoring runbook §7 | Operations |
| R-7 | Agents default to an older Claude model ID (`claude-sonnet-4-6`). | — | Low | Set `IDP_AGENT_MODEL` to a current model after an eval run (see I-5) | Technical |
| R-8 | Validation gaps: no Docker build and no real AWS deploy yet (OPA and Checkov now pass in CI). Merged straight to `main` without a PR, so CODEOWNERS review and `cdk-plan.yml` did not run first. | — | Medium | Retrospective CODEOWNERS review of `447bac3`; first real deploy goes to dev | Technical |

## 5. Recommended next improvements (prioritised)

| ID | Improvement | Closes |
|---|---|---|
| I-1 | Blue/green migration to `aws-eks-v2` with Secrets KMS encryption | G1, G2 |
| I-2 | Define the CodeBuild deploy and destroy projects in CDK (scoped roles, VPC, logs) | G3 |
| I-3 | Per-team authorisation on `/v1/status` and destroy (owner claim stored on the job) | G4 |
| I-4 | WAF on ALBs; customer-managed KMS keys for logs, S3 and DynamoDB | G5, G6 |
| I-5 | Move agents to a current model through `IDP_AGENT_MODEL` after a prompt/eval check | R-7 |
| I-6 | Pin EKS add-on versions per environment (`idp:addonVersions`) | G7 |
| I-7 | Automate the DR prerequisites (ECR replication rule, AWS Backup cross-region, Secrets replicas) | R-3 |
| I-8 | Point the Ops Agent at ECS deployments instead of CodeDeploy | G8 |

## 6. Test results — expected vs actual

**Environment.**

- Local container with no AWS account.
- AWS APIs emulated with moto 5.2.3; Python 3.13 venv.
- Node with aws-cdk-lib 2.272; cfn-lint 1.61.

| ID | Type | Test | Expected | Actual | Result |
|---|---|---|---|---|---|
| SMOKE-1 | Deployment | Synth of dev, uat and prod, plus cfn-lint on 18 templates and a replacement-impact diff against the base | All synthesize. 0 lint errors. No stateful replacement. | 6 stacks per environment; 0 errors (W3005/W3010 informational only); only node groups and the task definition are replaced | **PASS** |
| SMOKE-2a | Health / connectivity | `scripts/smoke-test.sh` against the live API (uvicorn → moto) | `/healthz` 200, `/readyz` 200, exit 0 | 200 / 200, exit 0 | **PASS** |
| SMOKE-2b | Health (negative) | Delete the job table, then probe | `/readyz` 503, smoke-test exit ≠ 0 | 503, exit 1 | **PASS** |
| SMOKE-3 | Core workflow | Catalog → provision → status → guarded destroy → destroy (12 checks) | 12/12 | 12/12 (us-east-1 ECR URI; CodeBuild deploy and destroy builds started; 409/422/404 guards hold) | **PASS** |
| SMOKE-4 | Concurrency | 50 parallel provision requests, 1 worker | 50 × 202, unique IDs, all persisted, 0 5xx | 50 × 202, 50 unique, 50 persisted, 0 5xx; p50 ≈ 480–620 ms, p95 ≈ 550–700 ms | **PASS** |
| UNIT-CDK | Unit | `npx jest` | All pass | 40/40 (base 23) | **PASS** |
| UNIT-API | Unit | `pytest` with coverage gate 80% | All pass, ≥ 80% | 106 passed (base 100), 99.81% | **PASS** |
| STATIC | Lint | `tsc --noEmit`; `bash -n` on scripts; YAML parse of workflows | Clean | Clean | **PASS** |
| OPA | Policy | `opa test` (CI, Policy Check run 47015623400) | All pass | OPA Rego Tests job succeeded | **PASS** |
| CI-SEC | Security | Checkov, Python security scan, secret scan (CI) | All pass | All three jobs succeeded | **PASS** |
| CI-API | Unit | Platform API Tests (CI, Service Deploy run 47015622907) | Pass | Succeeded; build/deploy skipped (demo mode: AWS vars unset) | **PASS** |
| E2E-AWS | Deployment | Real `cdk deploy`, Docker arm64 build, EKS | — | **Not exercised.** No AWS credentials; Docker daemon unavailable. | N/A |

To reproduce:

```bash
cd cdk && npx jest
```

```bash
cd platform && pip install -r api/requirements-dev.txt && python -m pytest
```

```bash
pip install 'moto[server]==5.2.3' && scripts/local-smoke/run.sh
```

## 7. Promotion record

| Step | Status |
|---|---|
| Committed to `claude/busy-franklin-2zro8x` | Done (`447bac3`) |
| Pushed to `main` (fast-forward from `f18eacd`), on explicit request from the repo owner | Done, 2026-12-03 |
| CI on `main`: Policy Check, Service Deploy tests | Pass; CDK Deploy and AWS deploy jobs skipped (demo mode) |
| Repository owner approval of all RC3 changes (`447bac3`, `d8f8f97`) | **Granted, 2026-12-03** |
| ADR-005 Security sign-off before first prod deploy | **Granted, 2026-12-03** |

| Role | Name | Decision | Date |
|---|---|---|---|
| Platform Owner | | | |
| Technical Owner | | | |
| Security Owner (ADR-005) | ADR-005 signer (repository owner) | Approved | 2026-12-03 |
| Operations Owner | | | |
