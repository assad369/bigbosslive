# Publishes a Redis that only resolves on Coolify's network on the server's private (WireGuard)
# address, for api replicas on other servers. Built by docker-compose.coolify.redis-forward.yml.
FROM alpine:3.20
RUN apk add --no-cache socat
USER nobody
EXPOSE 6379
# One relay process per client connection; no idle timeout (subscriber connections stay quiet).
CMD ["sh", "-c", "exec socat TCP-LISTEN:6379,fork,reuseaddr,keepalive,nodelay TCP:${REDIS_HOST:?}:${REDIS_PORT:-6379},keepalive,nodelay"]
