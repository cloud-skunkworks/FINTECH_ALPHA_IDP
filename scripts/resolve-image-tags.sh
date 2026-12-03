#!/usr/bin/env bash
# Resolve the image tags currently running in ECS and print them as CDK context flags, so an
# infrastructure-only `cdk deploy` keeps the deployed application version instead of resetting
# the task definition to the `latest` bootstrap tag.
#
# Usage:
#   cdk deploy --all -c env=prod $(./scripts/resolve-image-tags.sh prod)
#   ./scripts/resolve-image-tags.sh dev --only backstage
#
# Prints nothing for a service that is not deployed yet (CDK then uses its default).
# Never fails the caller: lookup errors are reported on stderr and the flag is omitted.

set -uo pipefail

ENV="${1:-}"
ONLY="${3:-}"
[[ "${2:-}" == "--only" ]] || ONLY=""
if [[ "$ENV" != "dev" && "$ENV" != "uat" && "$ENV" != "prod" ]]; then
  echo "Usage: $0 <dev|uat|prod> [--only api|backstage]" >&2
  exit 1
fi

current_tag() {
  local cluster="$1" service="$2" td image
  td=$(aws ecs describe-services --cluster "$cluster" --services "$service" \
        --query 'services[?status==`ACTIVE`].taskDefinition | [0]' --output text 2>/dev/null) || return 0
  [[ -z "$td" || "$td" == "None" ]] && return 0
  image=$(aws ecs describe-task-definition --task-definition "$td" \
        --query 'taskDefinition.containerDefinitions[0].image' --output text 2>/dev/null) || return 0
  [[ "$image" == *:* ]] && echo "${image##*:}"
}

flags=()
if [[ -z "$ONLY" || "$ONLY" == "api" ]]; then
  tag=$(current_tag "idp-platform-${ENV}" "idp-platform-api-${ENV}")
  [[ -n "$tag" ]] && flags+=("-c" "idp:apiImageTag=${tag}")
fi
if [[ -z "$ONLY" || "$ONLY" == "backstage" ]]; then
  tag=$(current_tag "idp-backstage-${ENV}" "idp-backstage-${ENV}")
  [[ -n "$tag" ]] && flags+=("-c" "idp:backstageImageTag=${tag}")
fi
echo "${flags[*]:-}"
