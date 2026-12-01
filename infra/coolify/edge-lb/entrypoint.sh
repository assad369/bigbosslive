#!/bin/sh
# Builds the HAProxy config from API_UPSTREAMS ("10.90.0.3:4501,10.90.0.3:4502,10.90.0.4:4501"),
# checks it and starts HAProxy. Add a replica or server: append its address and redeploy.
set -eu
: "${API_UPSTREAMS:?set API_UPSTREAMS, e.g. 10.90.0.3:4501,10.90.0.4:4501}"
cfg=/tmp/haproxy.cfg
cp /etc/edge-lb/haproxy.cfg.tmpl "$cfg"
for s in $(echo "$API_UPSTREAMS" | tr ',' ' '); do
  echo "  server $(echo "$s" | tr '.:' '__') $s" >> "$cfg"
done
haproxy -c -q -f "$cfg"
echo "edge-lb upstreams: $API_UPSTREAMS"
exec haproxy -W -db -f "$cfg"
