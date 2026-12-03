# ADR-004: EKS access entries, AL2023 nodes, Pod Identity, and the path to eks-v2

**Status:** Proposed (RC3; pending approval)
**Date:** 2026-12-02
**Deciders:** Technical Owner (platform-engineering), Security Owner, Operations Owner (SRE)
**Tags:** eks, security, compute, resiliency

---

## Context

- The cluster authenticated only through the `aws-auth` ConfigMap. That mechanism is fragile: a bad edit can lock out every admin, and the CDK kubectl Lambda is what writes it.
- The node groups used the CDK default AMI type, which resolves to `AL2_x86_64`. EKS publishes no AL2 AMIs for Kubernetes 1.33 or later, so the cluster cannot be upgraded past 1.32 while those groups exist.
- Workloads assume roles with IRSA (ADR-001). EKS Pod Identity is now the default AWS recommendation for new workloads, and it does not need a per-cluster OIDC trust in every role.
- `aws-cdk-lib/aws-eks` (v1) still works. `aws-eks-v2` (native `AWS::EKS::Cluster`, with no kubectl/custom-resource Lambda for the cluster) is the strategic construct, but adopting it **replaces the cluster**.
- Envelope encryption of Kubernetes Secrets with KMS cannot be added in place through the v1 cluster handler. The handler rejects encryption-config updates.

## Decision

1. Set `authenticationMode: API_AND_CONFIG_MAP`. Access entries become the primary mechanism, and `aws-auth` is kept only for compatibility. The move to `API` only follows once every mapping has been migrated.
2. Move the node groups to `AL2023_X86_64_STANDARD` and rename them (`system-al2023-<env>`, `workload-al2023-<env>`) so CloudFormation creates the new groups before it deletes the old ones. Set `maxUnavailablePercentage: 33`.
3. Install the `eks-pod-identity-agent` add-on. New workloads may use Pod Identity, and IRSA stays supported.
4. Defer the move to `aws-eks-v2` and to Secrets KMS encryption (gaps G1 and G2) to one **blue/green cluster migration**: build the v2 cluster beside the old one, move workloads over, then retire the old cluster.

## Consequences

- **Positive:**
  - Removes the Kubernetes ≥ 1.33 upgrade blocker.
  - Removes the single point of failure in cluster access.
  - Gives a forward path to Pod Identity.
- **Negative / risk:**
  - The authentication-mode change is **one-way**.
  - The node-group rename triggers a full node rotation, which needs a change window and PodDisruptionBudgets.
  - Kubernetes Secrets remain encrypted only with the AWS-owned key until the blue/green migration.
- **Rollback:**
  - Node groups: revert the PR. This causes another rotation.
  - Authentication mode: cannot be reverted.
