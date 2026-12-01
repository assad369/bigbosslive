#!/usr/bin/env bash
# Rolling deploy for the multi-server layout: redeploys one Coolify resource at a time and waits for
# it to be healthy again before touching the next, so the other servers keep serving meanwhile.
# Each replica drains first (SHUTDOWN_DRAIN_SECONDS) and edge-lb only routes to ready replicas.
#
#   COOLIFY_URL=https://coolify.example.com COOLIFY_TOKEN=… \
#     ./rolling-deploy.sh <app-uuid> [<app-uuid> ...]
#
# Pass the resources in the order to deploy them, one node stack at a time; the main app on Engine 2
# (jobs, link-web's API) can go last. Admin and link-web are separate apps. Needs curl and jq. The token needs the "deploy" and "read" abilities.
set -euo pipefail

: "${COOLIFY_URL:?e.g. https://coolify.example.com}"
: "${COOLIFY_TOKEN:?a Coolify API token}"
[ $# -ge 1 ] || { echo "usage: $0 <app-uuid> [<app-uuid> ...]" >&2; exit 1; }

# Accepted application status once a deploy has finished. A compose stack can report running:unknown,
# so both count; a replica that is not ready is not routed to anyway.
HEALTHY_PATTERN="${HEALTHY_PATTERN:-^running:(healthy|unknown)$}"
DEPLOY_TIMEOUT="${DEPLOY_TIMEOUT:-1200}"
# After a resource is back: edge-lb needs two good checks plus its 20s slow start.
SETTLE_SECONDS="${SETTLE_SECONDS:-30}"

# api [curl options] <path>
api() { local path="${*: -1}"; curl -fsS -m 30 -H "Authorization: Bearer $COOLIFY_TOKEN" -H "Accept: application/json" "${@:1:$#-1}" "$COOLIFY_URL/api/v1$path"; }

for app in "$@"; do
  name=$(api "/applications/$app" | jq -r .name)
  echo "== $name: deploying"
  deployment=$(api -X POST "/deploy?uuid=$app" | jq -r '.deployments[0].deployment_uuid')
  [ -n "$deployment" ] && [ "$deployment" != null ] || { echo "no deployment was queued for $app" >&2; exit 1; }

  deadline=$((SECONDS + DEPLOY_TIMEOUT))
  while :; do
    status=$(api "/deployments/$deployment" | jq -r .status)
    case "$status" in
      finished) break ;;
      failed | cancelled-by-user) echo "deployment $deployment: $status. Stopping; the remaining servers were not touched." >&2; exit 1 ;;
    esac
    [ $SECONDS -lt $deadline ] || { echo "deployment $deployment still '$status' after ${DEPLOY_TIMEOUT}s" >&2; exit 1; }
    sleep 10
  done

  deadline=$((SECONDS + 300))
  until status=$(api "/applications/$app" | jq -r .status) && [[ "$status" =~ $HEALTHY_PATTERN ]]; do
    [ $SECONDS -lt $deadline ] || { echo "$name is '$status' 5 minutes after its deploy. Stopping." >&2; exit 1; }
    sleep 5
  done
  echo "== $name: $status; settling ${SETTLE_SECONDS}s"
  sleep "$SETTLE_SECONDS"
done
echo "all done"
