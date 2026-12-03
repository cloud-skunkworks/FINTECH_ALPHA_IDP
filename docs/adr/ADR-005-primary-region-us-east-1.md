# ADR-005: Primary region us-east-1, ca-central-1 as recovery region

**Status:** Accepted (RC3). Signed off by the ADR-005 signer (repository owner, acting as Security Owner for this variant) on 2026-12-03.
**Date:** 2026-12-02
**Deciders:** Platform Owner, Security Owner, Technical Owner
**Tags:** region, compliance, dr, pipeda

---

## Context

The RC3 refactor brief asked for alignment to "current AWS / us-east-1 best practices". Until RC2, the platform defaulted to `ca-central-1`. Earlier documentation said that region was chosen for PIPEDA data-residency reasons.

`us-east-1` has the broadest service and feature availability. It is also the region where new AWS features usually launch first.

## Decision

- Make `us-east-1` the default (`DEFAULT_REGION` in `cdk/lib/idp-app.ts`, plus the API, scripts, workflows and docs). The `CDK_REGION` environment variable overrides it.
- The API's allowed provisioning regions are `us-east-1` and `ca-central-1`.
- Designate `ca-central-1` as the recovery region. See [disaster-recovery.md §5](../runbooks/disaster-recovery.md).

## Consequences

- **Sign-off record:** Security Owner sign-off was granted on 2026-12-03 for this variant. It covers moving the primary region to `us-east-1` and the residency position below. Re-sign if the data classification or customer base changes.
- **Data residency:**
  - Personal information of Canadian customers processed by workloads in `us-east-1` leaves Canada.
  - PIPEDA does not ban that transfer. It does require accountability, contractual protection and transparency, and some provincial or contractual obligations can be stricter.
  - Sign-off is recorded above. Running prod with `CDK_REGION=ca-central-1` remains possible with no code changes.
- **Migration:**
  - Changing the region of an existing environment is **not** an in-place update. It is a new deployment in the new region, followed by data migration: DynamoDB export/import, an Aurora snapshot copy, and Cognito user re-invitation.
  - Existing `ca-central-1` stacks are not touched by this change unless someone redeploys them with the new default. The deployment pipeline sets the region explicitly, so check `AWS_REGION` in the workflow env before the first RC3 prod run.
- **DR:** Failing over into `ca-central-1` lands data back inside Canada, which creates no new residency exposure.
