#!/usr/bin/env bash
# Local end-to-end smoke tests for the Platform API — no AWS account needed.
# Runs the real API (uvicorn) against moto_server as the AWS endpoint, then executes:
#   SMOKE-2  health/connectivity  (scripts/smoke-test.sh, positive + negative readiness case)
#   SMOKE-3  core workflow         (provision -> status -> guarded destroy -> destroy)
#   SMOKE-4  concurrency           (50 parallel provision requests)
# Only Cognito JWT signature verification is stubbed (smoke_app.py); scope checks still run.
#
# Prereqs: pip install -r platform/api/requirements-dev.txt 'moto[server]==5.2.3'
# Usage:   scripts/local-smoke/run.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; ROOT="$(cd "$HERE/../.." && pwd)"
export AWS_ACCESS_KEY_ID=testing AWS_SECRET_ACCESS_KEY=testing AWS_REGION=us-east-1
cleanup() { kill "${API_PID:-}" "${MOTO_PID:-}" 2>/dev/null || true; }
trap cleanup EXIT
moto_server -H 127.0.0.1 -p 5000 >/dev/null 2>&1 & MOTO_PID=$!
for _ in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:5000/moto-api/ && break; sleep 0.5; done
python -I "$HERE/seed.py"
AWS_ENDPOINT_URL=http://127.0.0.1:5000 ENVIRONMENT=dev JOB_TABLE_NAME=idp-provision-jobs-dev \
  COGNITO_USER_POOL_ID=us-east-1_smoke COGNITO_CLIENT_ID=smoke WEB_CONCURRENCY=1 OTEL_SDK_DISABLED=true \
  PYTHONPATH="$ROOT/platform:$HERE" uvicorn smoke_app:app --host 127.0.0.1 --port 8000 >/dev/null 2>&1 & API_PID=$!
for _ in $(seq 1 40); do curl -s -o /dev/null http://127.0.0.1:8000/healthz && break; sleep 0.5; done
echo "== SMOKE-2 health/connectivity"; SMOKE_RETRIES=1 "$ROOT/scripts/smoke-test.sh" --env dev --api-url http://127.0.0.1:8000 --skip-k8s
echo "== SMOKE-3 core workflow";        python -I "$HERE/workflow.py"
echo "== SMOKE-4 concurrency";          python -I "$HERE/concurrency.py"
echo "== SMOKE-2b readiness negative case (job table deleted -> /readyz 503, smoke-test exit 1)"
AWS_ENDPOINT_URL=http://127.0.0.1:5000 python -I -c "import boto3; boto3.client('dynamodb', region_name='us-east-1').delete_table(TableName='idp-provision-jobs-dev')"
code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/readyz)
if SMOKE_RETRIES=1 "$ROOT/scripts/smoke-test.sh" --env dev --api-url http://127.0.0.1:8000 --skip-k8s >/dev/null 2>&1; then rc=0; else rc=$?; fi
if [[ "$code" == 503 && "$rc" -ne 0 ]]; then echo "PASS | readyz=$code smoke-test exit=$rc (expected 503 / non-zero)";
else echo "FAIL | readyz=$code smoke-test exit=$rc (expected 503 / non-zero)"; exit 1; fi
echo "ALL LOCAL SMOKE TESTS PASSED"
