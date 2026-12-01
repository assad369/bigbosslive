# Edge load balancer in front of api replicas on several servers. Built by
# docker-compose.coolify.edge.yml; Coolify's Traefik terminates TLS and routes the API domain here (8080).
FROM haproxy:3.0-alpine
COPY haproxy.cfg.tmpl cloudflare-ips.lst /etc/edge-lb/
COPY --chmod=755 entrypoint.sh /usr/local/bin/edge-lb-entrypoint.sh
EXPOSE 8080 8404
HEALTHCHECK --interval=15s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/lb-health || exit 1
ENTRYPOINT ["/usr/local/bin/edge-lb-entrypoint.sh"]
