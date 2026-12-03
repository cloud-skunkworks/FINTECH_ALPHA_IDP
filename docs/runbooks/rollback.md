# Runbook — Rollback

**Owner (accountable):** Operations Owner (on-call SRE) · **Responsible:** Service / Technical Owner of the change
**Related:** [deployment.md](deployment.md), [troubleshooting.md](troubleshooting.md)

---

## 1. Decide quickly

| Symptom after a deploy | Action |
|---|---|
| New tasks fail to start / fail health checks | **Automatic** — ECS circuit breaker restores the previous task set. Verify only (§2). |
| Target 5xx alarm fires during rollout | **Automatic** — ECS deployment alarm rolls back. Verify only (§2). |
| Bad behaviour detected after rollout completed | **Application rollback** (§3) |
| Infrastructure change broke something | **Infrastructure rollback** (§4) |
| Data corruption | Stop writes, then [disaster-recovery.md](disaster-recovery.md) §4 |

Target: decision ≤ 10 min after detection; rollback complete ≤ 15 min.

## 2. Verify an automatic rollback

```bash
aws ecs describe-services --cluster idp-platform-prod --services idp-platform-api-prod \
  --query 'services[0].deployments[].{status:status,rollout:rolloutState,reason:rolloutStateReason,td:taskDefinition}'
```

Expected: the `PRIMARY` deployment points at the previous task-definition revision with `rolloutState=COMPLETED`.
The CloudFormation update will show `UPDATE_ROLLBACK_COMPLETE`. Open a ticket to fix forward.

## 3. Application rollback (redeploy a previous image)

Every release is an immutable git-SHA tag in ECR, so rollback is a normal deploy of an older tag.

1. Find the last good tag:
   ```bash
   aws ecr describe-images --repository-name idp-platform-api-prod \
     --query 'sort_by(imageDetails,&imagePushedAt)[-5:].[imageTags[0],imagePushedAt]' --output table
   ```
2. GitHub → Actions → **Service Deploy** → *Run workflow*: `environment=prod`, `action=rollback`, `image_tag=<sha>`.
   This skips build/test, verifies the tag exists and runs `cdk deploy … -c idp:apiImageTag=<sha>`.
3. Break-glass equivalent:
   ```bash
   cd cdk && npx cdk deploy IdpPlatformApiStack-prod --exclusively -c env=prod -c idp:apiImageTag=<sha> --require-approval never
   ```
4. Verify with `./scripts/smoke-test.sh --env prod`.

> Do **not** use `aws ecs update-service --task-definition …` directly: the next CDK deploy would revert it
> and it creates drift (`drift-detect.yml` will open an issue).

## 4. Infrastructure rollback

1. Failed CloudFormation updates roll back automatically. If a stack is stuck in `UPDATE_ROLLBACK_FAILED`,
   follow [cdk-failures.md](cdk-failures.md).
2. For a completed but harmful change: `git revert` the PR, merge → `cdk-deploy.yml` redeploys the prior state.
3. **Non-reversible changes (no automatic way back):**
   - EKS `authenticationMode` (only `CONFIG_MAP → API_AND_CONFIG_MAP → API`).
   - Node-group AMI/rename (reverting re-creates node groups — another full node rotation).
   - Deletion of retained resources (Aurora, DynamoDB, Cognito pool, S3) — restore from backup instead.

## 5. After every rollback

- Post in `#idp-incidents`: what, when, tag/commit rolled back to.
- Create a fix-forward issue owned by the Service/Technical Owner.
- If the automatic guards did not fire, raise an alarm-tuning action ([monitoring.md](monitoring.md)).
