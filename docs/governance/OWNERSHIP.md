# Ownership & Accountability Model (RACI)

**Status:** Approved for RC3 · **Owner:** Platform Owner · **Review cadence:** quarterly, and on any new stack/component
**Framework:** TOGAF 10 — Architecture Governance (Part VI) and Architecture Content Framework stakeholder mapping.

This document is the single source of truth for *who* owns each part of the IDP. Every runbook, ADR and
CODEOWNERS entry references the roles defined here. Names of individuals live in the on-call tool, not in Git.

---

## 1. Ownership roles

| Role | TOGAF stakeholder mapping | Accountable for | GitHub team (CODEOWNERS) |
|---|---|---|---|
| **Platform Owner** | Architecture Board sponsor; Business Architecture owner | Product roadmap, golden-path scope, cost envelope, risk acceptance, release promotion approval | `@your-org/platform-engineering` (leads) |
| **Service Owner** | Application Architecture owner (per service) | Platform API and Backstage behaviour, API contracts, SLOs, release content | `@your-org/backend-leads` (API), `@your-org/platform-engineering` (Backstage) |
| **Technical Owner** | Technology Architecture owner | CDK code, VPC, EKS, ECS, data stores, CI/CD pipelines, dependency currency | `@your-org/platform-engineering` + `@your-org/sre` |
| **Operations Owner** | Operations / SRE (Architecture Change Management, Phase H) | Monitoring, alerting, on-call, incident response, DR execution, drift remediation | `@your-org/sre` |
| **Security Owner** | Security Architecture (cross-cutting) | IAM, network boundaries, encryption, policy-as-code, audit evidence, exception approvals | `@your-org/security` |

**Rule:** exactly one **A**ccountable role per row. "R" may be shared.

---

## 2. Component RACI

R = Responsible · A = Accountable · C = Consulted · I = Informed

| Component (stack / path) | Platform | Service | Technical | Operations | Security |
|---|:-:|:-:|:-:|:-:|:-:|
| Network — `IdpNetworkStack` (`cdk/lib/domains/technology/network-stack.ts`) | I | I | **A/R** | C | C |
| Compute — `IdpEksStack` (`compute-stack.ts`) | I | I | **A/R** | R | C |
| Alerting — `IdpAlertingStack` (`data/alerting-stack.ts`) | I | I | R | **A/R** | I |
| Platform API — `IdpPlatformApiStack` + `platform/api/` | C | **A/R** | R | C | C |
| Developer Portal — `IdpBackstageStack` + `platform/backstage/` | C | **A/R** | R | C | C |
| Observability — `IdpObservabilityStack` + `otel/` | I | C | R | **A/R** | C |
| Golden-path constructs — `cdk/lib/constructs/` | C | C | **A/R** | I | C |
| AI agents — `platform/agents/` | **A** | R | C | C | C |
| Policy-as-code — `policy/`, `k8s/gatekeeper/` | I | I | R | I | **A/R** |
| Kubernetes RBAC / namespaces — `k8s/rbac/`, `k8s/namespaces/` | I | I | R | C | **A** |
| CI/CD — `.github/workflows/` | I | C | **A/R** | C | C |
| Documentation — `docs/` | **A** | R | R | R | R |

## 3. Process RACI

| Process | Platform | Service | Technical | Operations | Security | Runbook |
|---|:-:|:-:|:-:|:-:|:-:|---|
| Infrastructure change (PR → deploy) | I | C | **A/R** | C | C | [deployment.md](../runbooks/deployment.md) |
| Application release | I | **A/R** | C | I | I | [deployment.md](../runbooks/deployment.md) |
| Production promotion approval | **A** | R | R | C | C | [deployment.md §5](../runbooks/deployment.md) |
| Rollback | I | R | R | **A** | I | [rollback.md](../runbooks/rollback.md) |
| Incident response | I | R | R | **A/R** | C | [troubleshooting.md](../runbooks/troubleshooting.md) |
| Disaster recovery (declare / execute) | **A** (declare) | R | R | **R** (execute) | C | [disaster-recovery.md](../runbooks/disaster-recovery.md) |
| Monitoring & alert tuning | I | C | C | **A/R** | I | [monitoring.md](../runbooks/monitoring.md) |
| Drift remediation | I | I | R | **A** | C | [cdk-failures.md](../runbooks/cdk-failures.md) |
| IAM / network boundary change | I | C | R | I | **A** | ADR required |
| Security exception / risk acceptance | **A** | C | C | I | R | ADR required |
| Developer onboarding | **A** | R | I | I | I | [QUICKSTART.md](../onboarding/QUICKSTART.md) |
| Dependency & version currency | I | R | **A/R** | I | C | [CHANGELOG.md](../../CHANGELOG.md) |

## 4. Architecture governance gates

| Gate | Trigger | Required approvers | Evidence |
|---|---|---|---|
| ADR | New stack, region, data store, auth model, or security-boundary change | Technical + Security (+ Platform for cost/scope) | `docs/adr/ADR-NNN-*.md` |
| PR review | Any change | CODEOWNERS for touched paths | GitHub review |
| Pre-prod | Merge to `main` | CI green: tests, synth, cfn-lint, OPA, Checkov | Workflow run |
| Prod promotion | `deploy-prod` job | GitHub Environment `prod` reviewers (Platform Owner delegate) | Environment approval log |
| Post-deploy | Every prod deploy | Operations | `smoke-test.sh` output in run log |

## 5. Escalation

1. On-call SRE (Operations) — owns the incident clock.
2. Service Owner for the affected component (table §2).
3. Technical Owner if infrastructure is implicated.
4. Security Owner immediately for any suspected credential, data, or boundary exposure.
5. Platform Owner for customer-impacting decisions (DR declaration, risk acceptance).
