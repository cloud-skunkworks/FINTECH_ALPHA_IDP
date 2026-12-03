# RC3 Smoke Test Report

**Date:** 2026-12-02
**Branch:** `claude/busy-franklin-2zro8x` (uncommitted)
**Region:** `us-east-1`

Full expected-vs-actual table: [REFACTOR-REPORT-RC3.md §6](REFACTOR-REPORT-RC3.md#6-test-results--expected-vs-actual).

| Area | Check | Result |
|------|-------|--------|
| Deployment | Synth of dev, uat and prod, plus cfn-lint on 18 templates | 0 errors. No stateful replacement. |
| Health | `smoke-test.sh` against uvicorn + moto (positive) | `/healthz` 200, `/readyz` 200, exit 0 |
| Health | Negative case: job table deleted | `/readyz` 503, exit 1 |
| Core workflow | `scripts/local-smoke/workflow.py` | 12/12 PASS |
| Concurrency | 50 parallel provision requests | 50 × 202, 0 5xx, all persisted |
| CDK | jest | 40/40 |
| API | pytest | 106 passed, 99.81% coverage |

**Not exercised:**
- OPA: the binary download was blocked.
- Docker build.
- Real AWS deploy.

---

# RC2 Consolidated Smoke Test Report

Date: 2026-10-01 · Branch: `claude/practical-clarke-ETxP2`

| Area | Check | Result |
|------|-------|--------|
| Platform API | `python -m pytest` from `platform/` (Python 3.12) | 100 passed, coverage 99.8% (gate 80%) |
| Platform API | `pip check` on pinned requirements | clean |
| Platform API | Live uvicorn: `GET /healthz` | 200 |
| Platform API | Live uvicorn: `POST /v1/provision`, `GET /v1/catalog` without token | 401 (auth enforced) |
| CDK | `tsc --noEmit` | clean |
| CDK | `npm test` (jest, dev + prod stacks) | 23 passed |
| CDK | `cdk synth` dev and prod (AZ lookup pre-seeded) | success |
| Policy | `opa test policy/rego policy/tests` | 24/24, 100% coverage |
| Scripts | `bash -n` + shellcheck on bootstrap, drift-check, smoke-test | clean |
| Scripts | `smoke-test.sh --env dev --dry-run` | passes |
| YAML | All workflows, k8s manifests, otel configs parse | ok |

## Not exercised (needs real AWS / cluster)
- `cdk deploy`, `bootstrap.sh` without `--dry-run`, `smoke-test.sh` against a live API/EKS
- Docker image build and ARM64 run
- Backstage template end-to-end
- GitHub Actions workflows (only YAML-parsed locally)
