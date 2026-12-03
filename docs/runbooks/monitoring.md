# Runbook — Monitoring & Alerting

**Owner:** Operations Owner (SRE) · **Consulted:** Service Owners for thresholds
**Related:** [troubleshooting.md](troubleshooting.md), [OWNERSHIP.md](../governance/OWNERSHIP.md)

---

## 1. Signal flow

```
ECS / ALB / DynamoDB / EKS metrics ─► CloudWatch alarms ─► SNS idp-platform-alerts-<env> (KMS) ─► PagerDuty / Slack / Ops Agent
Pods ─► OTel Collector (IRSA) ─► AMP (metrics) · CloudWatch Logs /idp/<env>/* · X-Ray (traces)
```

All alarms publish to **one topic per environment** (`IdpAlertingStack`). Subscribers are attached to the
topic, never to individual alarms. Set `-c idp:alertEmail=<list>` for an email subscriber; attach PagerDuty
and Slack (Amazon Q Developer in chat applications) out of band.

## 2. Alarm catalog

| Alarm | Condition | Severity | Auto-action | First response |
|---|---|---|---|---|
| `idp-platform-api-error-rate-<env>` | Target 5xx > 10 per 5 min, 2 periods | SEV2 | **Rolls back an in-flight ECS deployment** | troubleshooting §2 |
| `idp-platform-api-latency-p99-<env>` | p99 > 2 s, 2 × 5 min | SEV3 | — | troubleshooting §3 |
| `idp-platform-api-unhealthy-hosts-<env>` | ≥ 1 unhealthy target, 3 min | SEV2 | ECS replaces task | troubleshooting §2 |
| `idp-backstage-unhealthy-hosts-<env>` | ≥ 1 unhealthy target, 5 min | SEV3 | ECS replaces task | troubleshooting §5 |
| `<service>-<env>-memory-high` (per workload) | pod memory > 80%, 3 × 5 min | SEV3 | — | owning team |

All platform alarms send both ALARM and OK notifications (OK lets the Ops Agent auto-resolve).

## 3. Dashboards

- **CloudWatch → Dashboards → `idp-platform-health-<env>`**: API request rate, target 5xx, p99 latency,
  job-table capacity, throttles and system errors.
- **ECS Container Insights (enhanced)** for the Platform API cluster: per-task CPU/memory, restarts.
- **AMP / Grafana**: Kubernetes and workload metrics via OTel.

## 4. SLOs (Platform API)

| SLI | SLO | Measured by |
|---|---|---|
| Availability (non-5xx / all) | 99.9% monthly | ALB `HTTPCode_Target_5XX_Count` / `RequestCount` |
| Latency | p99 < 2 s | ALB `TargetResponseTime` p99 |
| Provisioning completion | 95% of jobs SUCCESS ≤ 15 min | DynamoDB job `completed_at - created_at` |

Error budget burn > 2× for 1 h → freeze non-urgent API releases (Service Owner decides).

## 5. Logs — useful queries

CloudWatch Logs Insights, log group `/ecs/idp-platform-api-<env>`:

```
fields @timestamp, event, request_id, status_code, duration_ms, error
| filter event in ["http.request.error", "unhandled_exception", "provision.cdk_trigger.failed"]
| sort @timestamp desc | limit 50
```

Trace one request end to end by `request_id` (propagated from the `X-Request-ID` header):

```
fields @timestamp, event, path, status_code | filter request_id = "<id>" | sort @timestamp asc
```

## 6. Daily checks (automated where possible)

| Check | Automation |
|---|---|
| Drift between Git and AWS | `drift-detect.yml` 06:00 UTC; prod drift opens a GitHub issue |
| Alarms in ALARM state | `aws cloudwatch describe-alarms --state-value ALARM --alarm-name-prefix idp-` |
| Stuck jobs (PENDING/PLANNING > 30 min) | PLAYBOOK.md §3 query |
| Unpinned EKS add-ons in prod | `cdk synth` warnings |

## 7. Changing alarms

Alarm definitions live in CDK (`platform-api-stack.ts`, `backstage-stack.ts`, `workload-template.ts`). Changes go
through a PR reviewed by Operations; never edit thresholds in the console (drift detection will flag it).
