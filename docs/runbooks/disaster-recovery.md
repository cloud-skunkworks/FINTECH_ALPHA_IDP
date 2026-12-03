# Runbook — Disaster Recovery

**Declares DR:** Platform Owner · **Executes:** Operations Owner (SRE) with Technical Owner · **Consulted:** Security Owner
**Primary region:** `us-east-1` · **Recovery region:** `ca-central-1` (approved secondary)

---

## 1. Objectives

| Tier | Component | RPO | RTO | Mechanism |
|---|---|---|---|---|
| 1 | Platform API + job state | ≤ 5 min | 4 h | DynamoDB PITR; stateless service redeployed from Git + ECR |
| 1 | Cognito user pool | n/a (config) | 4 h | Re-created from CDK; users re-invited (pool is not replicated) |
| 2 | Backstage + Aurora | ≤ 5 min (PITR) / 24 h (snapshot) | 8 h | Aurora PITR / cross-region snapshot copy |
| 2 | EKS + workloads | n/a (stateless) | 8 h | Rebuild from CDK; workloads redeployed by their pipelines |
| 3 | Metrics / dashboards | best effort | 24 h | AMP is regional; history not recovered |

These targets assume the out-of-region prerequisites in §5 are in place. Until then the realistic RTO for a
full regional loss is **≥ 24 h** — this is recorded as risk R-3 in the RC3 report.

## 2. Scenario matrix

| Scenario | Go to |
|---|---|
| Single AZ impaired | §3 — no action expected; verify self-healing |
| Bad data written (logical corruption) | §4 point-in-time restore |
| Stack or resource accidentally deleted | §4 (data) + redeploy stack |
| Full region outage (`us-east-1`) | §5 regional failover |
| Account compromise | Security Owner leads; §5 into a clean account |

## 3. AZ failure (expected automatic)

Platform resources span 3 AZs. Prod has 3 NAT gateways, ≥ 3 API tasks, an Aurora reader, and node groups
across 3 AZs. Verify:

```bash
aws ecs describe-services --cluster idp-platform-prod --services idp-platform-api-prod --query 'services[0].runningCount'
```

```bash
kubectl get nodes -L topology.kubernetes.io/zone
```

Non-prod uses a single NAT gateway: an AZ loss there can stop egress for the whole environment (accepted cost trade-off).

## 4. Point-in-time restore (logical corruption)

**DynamoDB job table** — restore to a new table, verify it, then swap the name:

```bash
aws dynamodb restore-table-to-point-in-time --source-table-name idp-provision-jobs-prod \
  --target-table-name idp-provision-jobs-prod-restore --restore-date-time <ISO-8601>
```

Then either copy the affected items back, or (full swap) temporarily point the service at the restored table by
setting `JOB_TABLE_NAME` through a CDK change. Do **not** delete the original table (deletion protection is on).

**Aurora (Backstage)**:

```bash
aws rds restore-db-cluster-to-point-in-time --source-db-cluster-identifier <cluster-id> \
  --db-cluster-identifier idp-backstage-prod-restore --restore-to-time <ISO-8601> --use-latest-restorable-time false
```

Add a Serverless v2 instance to the restored cluster, validate, then update the `host` key of
`/idp/prod/backstage-db` and force a new Backstage deployment.

## 5. Regional failover to `ca-central-1`

**Prerequisites (must be in place before an event — Technical Owner):**
1. CDK bootstrapped in `ca-central-1` for the prod account.
2. ECR registry replication `us-east-1 → ca-central-1` for `idp-platform-api-prod` and `idp-backstage-prod`.
3. Aurora snapshot copy to `ca-central-1` (AWS Backup cross-region copy rule).
4. DynamoDB: either a Global Table replica in `ca-central-1` (the table is already modelled as `AWS::DynamoDB::GlobalTable`; adding a replica is an in-place change) or AWS Backup cross-region copies.
5. Secrets Manager replicas for `/idp/prod/*`.
6. Route 53 private hosted zone records for the internal ALBs with health checks.

**Execution:**

```bash
export CDK_REGION=ca-central-1
```

```bash
cd cdk && npx cdk deploy --all -c env=prod -c idp:apiImageTag=<last-good-sha> -c idp:vpcCidr=10.1.0.0/16 --require-approval broadening
```

Then restore Aurora from the copied snapshot, update DNS to the new ALBs, re-invite Cognito users, and run
`AWS_REGION=ca-central-1 ./scripts/smoke-test.sh --env prod`.

> Data-residency note: `ca-central-1` is the approved residency region for PIPEDA-scoped data, so failing over
> into it does not create a new residency exposure.

## 6. DR testing

| Test | Frequency | Owner | Evidence |
|---|---|---|---|
| DynamoDB PITR restore to a scratch table | Quarterly | Operations | Ticket with restore time |
| Aurora PITR restore | Quarterly | Operations | Ticket |
| Full-stack synth + deploy into `ca-central-1` (non-prod account) | Semi-annually | Technical | Workflow run |
| Tabletop: region loss | Annually | Platform | Post-exercise report |
