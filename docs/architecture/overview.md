# IDP Platform — Architecture Description

**Version:** RC3 (as-built) · **Primary region:** `us-east-1` · **Owner:** Technical Owner (see [OWNERSHIP.md](../governance/OWNERSHIP.md))
**Structure:** TOGAF 10 Architecture Content Framework — Vision → Business → Data → Application → Technology → Security → Gaps.

> This document describes what the CDK code in `cdk/` deploys today. Items not yet implemented are listed
> in §8 (Gap analysis), never in the as-built sections.

---

## 1. Architecture Vision (Phase A)

The IDP is a self-service infrastructure "vending machine" for regulated FinTech workloads on AWS. A developer
requests a golden-path service and receives a namespace, IRSA role, ECR repository, log group and alarms
in ≤ 15 minutes, without writing IaC or raising a ticket.

| Driver | Architecture response |
|---|---|
| Speed to production | Catalog templates + async provisioning API |
| PCI-DSS v4.0 / SOC 2 | Private-only ingress, MFA, least-privilege IAM, audit logs, policy-as-code |
| Cost control | Spot/Fargate Spot in non-prod, Graviton, VPC endpoints, mandatory cost tags |
| Operability | Rolling deploys with automatic rollback, single alert topic, daily drift detection |

**Stakeholders & ownership:** five roles (Platform, Service, Technical, Operations, Security). Full RACI in
[OWNERSHIP.md](../governance/OWNERSHIP.md).

---

## 2. Business Architecture (Phase B)

```
Developer ──► Backstage form ──► POST /v1/provision ──► job PENDING (DynamoDB)
                                        │
                                        ├─► ECR repo pre-created (sync)
                                        └─► CodeBuild idp-cdk-deploy (async) ──► CloudFormation
                                                         │
                                  job PLANNING ──► SUCCESS / FAILED ──► Slack
```

| Capability | Actor | Service |
|---|---|---|
| Discover templates | Developer | `GET /v1/catalog` |
| Request infrastructure | Developer / Backstage | `POST /v1/provision` (scope `idp:provision`) |
| Track progress | Developer | `GET /v1/status/{job_id}` (scope `idp:read`) |
| Decommission | Service team (with approval) | `DELETE /v1/provision/{id}` (scope `idp:destroy`, SUCCESS jobs only) |
| Review IaC | Review Agent + human | GitHub PR |
| Triage alerts | Ops Agent + on-call | Alert topic → Slack |

---

## 3. Data / Information Architecture (Phase C — Data)

| Data entity | Store | Classification | Retention | Backup / DR |
|---|---|---|---|---|
| Provisioning jobs | DynamoDB `idp-provision-jobs-<env>` (on-demand) | Confidential (no PAN/PII) | `expires_at` TTL attribute (optional) | PITR 35 days; deletion protection in prod |
| Backstage catalog | Aurora PostgreSQL 16 Serverless v2 (isolated subnets) | Internal | n/a | Automated backups 30 d (prod) / 1 d; encrypted |
| Secrets | Secrets Manager `/idp/<env>/*` | Secret | n/a | Retained in prod |
| Container images | ECR (scan on push, immutable SHA tags) | Internal | 50 images (API) / 30 (Backstage) | Rebuildable from Git |
| Metrics | Amazon Managed Prometheus | Internal | 150 d (service default) | n/a |
| Application logs | CloudWatch Logs `/idp/<env>/*`, `/ecs/*` | Confidential | 1 yr prod / 30 d non-prod | Prod archive bucket (S3 → IA 30 d → Glacier IR 90 d) |
| Network audit | VPC Flow Logs (ALL) | Confidential | 1 yr prod | Retained |
| Request audit | ALB access logs (S3, SSE-S3) | Confidential | 400 d prod / 30 d | Retained bucket |

---

## 4. Application Architecture (Phase C — Application)

| Component | Technology | Runtime | Owner |
|---|---|---|---|
| Platform API | FastAPI (Python 3.12), uvicorn, PyJWT | ECS Fargate ARM64, internal ALB | Service |
| Developer Portal | Backstage | ECS Fargate, internal ALB | Service |
| IaC / Review / Ops agents | Anthropic SDK (`IDP_AGENT_MODEL`, default `claude-sonnet-4-6`) | CodeBuild / GitHub Actions / Lambda | Platform |
| Golden-path constructs | `WorkloadTemplate`, `IrsaRole` (CDK) | CloudFormation | Technical |
| Policy | OPA/Rego (CI) + Gatekeeper (admission) | GitHub Actions / EKS | Security |

**Platform API resiliency patterns (RC3):** process-wide boto3 clients with adaptive retries (5 attempts) and
3 s / 10 s connect/read timeouts; non-blocking log driver; read-only root filesystem with `/tmp` scratch volume;
graceful shutdown (uvicorn 25 s < ECS stopTimeout 30 s); worker count from `WEB_CONCURRENCY`.

---

## 5. Technology Architecture (Phase D)

### 5.1 Stack topology and deployment order

```
IdpNetworkStack ─┬─► IdpEksStack ─► IdpPlatformApiStack ─┐
                 │                                        ├─► IdpObservabilityStack
                 ├─► IdpBackstageStack                    │
IdpAlertingStack ┴────────────────────────────────────────┘
```

| Stack | Key resources |
|---|---|
| `IdpNetworkStack-<env>` | VPC (3 AZ; public /24, private /22, isolated /24), NAT ×3 prod / ×1 non-prod, flow logs, 2 gateway + 11 interface endpoints |
| `IdpAlertingStack-<env>` | KMS key (rotation on) + encrypted SNS topic `idp-platform-alerts-<env>` |
| `IdpEksStack-<env>` | EKS 1.36, private API in prod, access entries (`API_AND_CONFIG_MAP`), AL2023 managed node groups (system tainted; workload Spot in non-prod), add-ons incl. Pod Identity agent |
| `IdpPlatformApiStack-<env>` | ECR, DynamoDB job table, Cognito (MFA, Plus tier threat protection), ECS service + internal ALB, alarms |
| `IdpBackstageStack-<env>` | ECR, Aurora Serverless v2, ECS service + internal ALB, alarm |
| `IdpObservabilityStack-<env>` | AMP workspace, OTel collector IRSA role, log groups, archive bucket (prod), dashboard |

### 5.2 Network topology

```
            Corporate network / VPN / PrivateLink (no internet ingress)
                                 │
        ┌────────────────────────┼───────────────────────────────┐
        │ VPC 10.0.0.0/16 (context idp:vpcCidr)                   │
        │  Public /24 ×3   NAT gateways only                      │
        │  Private /22 ×3  internal ALBs, ECS tasks, EKS nodes    │
        │  Isolated /24 ×3 Aurora (no route to internet)          │
        └─────────────────────────────────────────────────────────┘
VPC endpoints: S3, DynamoDB (gateway) · ECR api/dkr, STS, EKS Auth, KMS, Secrets Manager,
               SSM, SSM Messages, CloudWatch Logs, CloudWatch Monitoring, AMP workspaces (interface)
```

### 5.3 Delivery

- **Infrastructure:** `cdk-plan.yml` (PR: tsc, synth ×3 envs, OPA, Checkov, Infracost) → `cdk-deploy.yml` (dev → uat → prod with Environment approval). Running image tags are preserved via `scripts/resolve-image-tags.sh`.
- **Application:** `service-deploy.yml` builds an ARM64 image tagged with the git SHA (immutable), scans with Trivy, deploys via `cdk deploy -c idp:apiImageTag=<sha>`; prod promotion copies the image by digest across accounts.
- **Automatic rollback:** ECS circuit breaker (tasks fail to start) + deployment alarm on target 5xx (bad behaviour after start).

---

## 6. Security Architecture (cross-cutting)

| Layer | Control (as built) |
|---|---|
| Ingress | Internal ALBs only; HTTPS + TLS 1.3 policy when ACM cert context is supplied (prod warns if absent); invalid-header dropping; deletion protection (prod) |
| Identity — humans | Cognito MFA required (TOTP), self sign-up disabled, threat protection full-function; IAM Identity Center for AWS |
| Identity — workloads | Task roles scoped per action/resource; IRSA per ServiceAccount; Pod Identity agent available |
| Identity — CI | GitHub OIDC; no static keys; workflow inputs passed via env (no shell interpolation) |
| Cluster access | EKS access entries + legacy aws-auth; private endpoint in prod |
| Secrets | Secrets Manager; injected at task start; never in env plaintext or templates |
| Encryption at rest | DynamoDB, Aurora, S3, ECR, EBS: AWS-managed keys; alert topic: customer-managed KMS |
| Supply chain | Immutable SHA tags, scan-on-push, Trivy gate, SBOM + provenance attestations |
| Admission | Pod Security Admission `restricted` + Gatekeeper constraints |
| Audit | VPC flow logs, ALB access logs, EKS control-plane logs (all 5 types), CloudTrail (org) |

---

## 7. Approved regions

- `us-east-1` — **Primary** (RC3; [ADR-005](../adr/ADR-005-primary-region-us-east-1.md)). Data-residency sign-off required before prod cut-over.
- `ca-central-1` — Approved secondary / DR target; residency region for PIPEDA-scoped data.

SCP `restrict-regions` blocks all other regions. The API rejects any other `region` with HTTP 422.

---

## 8. Gap analysis (Phase E input)

| # | Gap | Target | Owner |
|---|---|---|---|
| G1 | EKS secrets envelope encryption not enabled (cannot be added in place via CDK v1 handler) | Enable on next cluster build (blue/green, ADR-004) | Technical |
| G2 | `aws-eks` (v1) module; target is `aws-eks-v2` native resources | Blue/green cluster migration | Technical |
| G3 | CodeBuild projects `idp-cdk-deploy` / `idp-cdk-destroy` are prerequisites not defined in CDK | Add a `ProvisioningPipelineStack` | Technical |
| G4 | No per-team ownership check on status/destroy (client-credentials tokens carry no team) | Map `client_id` → team; enforce in API | Service + Security |
| G5 | Customer-managed KMS keys for data stores | CMK per data class (requires replacement for Aurora) | Security |
| G6 | WAF not attached (ALBs are internal) | Attach WAF if/when exposed via API Gateway / CloudFront | Security |
| G7 | EKS add-on versions unpinned (prod warns) | Pin via `idp:addonVersions` | Operations |
| G8 | Ops Agent correlates CodeDeploy deployments, which the platform no longer uses | Read ECS service deployments | Platform |
