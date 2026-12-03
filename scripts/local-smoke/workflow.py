"""Core-workflow smoke: provision -> status -> guarded destroy -> destroy, with AWS side-effect checks."""
import json, os, sys, time
import boto3, httpx

API = "http://127.0.0.1:8000"
kw = dict(region_name="us-east-1", endpoint_url="http://127.0.0.1:5000")
ddb, ecr, cb = (boto3.client(s, **kw) for s in ("dynamodb", "ecr", "codebuild"))
H = {"Authorization": "Bearer smoke", "X-Request-ID": "smoke-core-1"}
rows = []

def check(step, expected, actual, ok):
    rows.append({"step": step, "expected": expected, "actual": actual, "result": "PASS" if ok else "FAIL"})

c = httpx.Client(base_url=API, headers=H, timeout=10)
r = c.get("/v1/catalog"); n = len(r.json()) if r.status_code == 200 else 0
check("3.1 GET /v1/catalog", "200, 6 templates", f"{r.status_code}, {n} templates", r.status_code == 200 and n == 6)

payload = {"service_name": "smoke-payments", "environment": "dev", "template_id": "eks-microservice",
           "size": "sm", "owner_team": "payments-team", "cost_centre": "CC-1234"}
r = c.post("/v1/provision", json=payload); body = r.json()
job = body.get("job_id")
check("3.2 POST /v1/provision", "202 ACCEPTED, region defaults us-east-1, ECR URI in us-east-1",
      f"{r.status_code} {body.get('status')}, ecr={body.get('ecr_repository')}",
      r.status_code == 202 and ".dkr.ecr.us-east-1." in body.get("ecr_repository", ""))
check("3.3 X-Request-ID propagated", "smoke-core-1", r.headers.get("x-request-id"), r.headers.get("x-request-id") == "smoke-core-1")

repos = [x["repositoryName"] for x in ecr.describe_repositories()["repositories"]]
check("3.4 ECR repo pre-created", "smoke-payments-dev exists", str(repos), "smoke-payments-dev" in repos)

time.sleep(1)  # background task
r = c.get(f"/v1/status/{job}"); st = r.json().get("status")
check("3.5 GET /v1/status/{id}", "200, status PLANNING (deploy build started)", f"{r.status_code}, {st}", r.status_code == 200 and st == "PLANNING")
builds = cb.list_builds_for_project(projectName="idp-cdk-deploy")["ids"]
check("3.6 CodeBuild deploy started", ">=1 build on idp-cdk-deploy", f"{len(builds)} build(s)", len(builds) >= 1)

r = c.post("/v1/provision", json={**payload, "environment": "prod", "size": "xs"})
check("3.7 Policy: xs in prod rejected", "422", str(r.status_code), r.status_code == 422)
r = c.post("/v1/provision", json={**payload, "region": "eu-west-1"})
check("3.8 Policy: unapproved region rejected", "422", str(r.status_code), r.status_code == 422)

r = c.request("DELETE", f"/v1/provision/{job}", json={"confirm": True, "reason": "smoke test teardown"})
check("3.9 DELETE while PLANNING", "409 (only SUCCESS jobs destroyable)", str(r.status_code), r.status_code == 409)

ddb.update_item(TableName="idp-provision-jobs-dev", Key={"job_id": {"S": job}},
                UpdateExpression="SET #s = :s", ExpressionAttributeNames={"#s": "status"},
                ExpressionAttributeValues={":s": {"S": "SUCCESS"}})
r = c.request("DELETE", f"/v1/provision/{job}", json={"confirm": True, "reason": "smoke test teardown"})
check("3.10 DELETE after SUCCESS", "202 DESTROY_ACCEPTED", f"{r.status_code} {r.json().get('status')}", r.status_code == 202)
time.sleep(1)
st = c.get(f"/v1/status/{job}").json().get("status")
builds = cb.list_builds_for_project(projectName="idp-cdk-destroy")["ids"]
check("3.11 Destroy pipeline started", "status APPLYING, >=1 build on idp-cdk-destroy", f"{st}, {len(builds)} build(s)", st == "APPLYING" and len(builds) >= 1)

r = c.get(f"/v1/status/00000000-0000-0000-0000-000000000000")
check("3.12 Unknown job", "404", str(r.status_code), r.status_code == 404)

for row in rows: print(f"{row['result']:4} | {row['step']:<38} | exp: {row['expected']:<55} | act: {row['actual']}")
json.dump(rows, open(os.environ.get("SMOKE_RESULTS", "/dev/null"), "w"), indent=1)
sys.exit(0 if all(r["result"] == "PASS" for r in rows) else 1)
