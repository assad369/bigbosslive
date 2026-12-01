/**
 * Set on SIGTERM. While set, `/readyz` answers 503, so a load balancer that checks readiness
 * (edge-lb, see docs/COOLIFY.md "Several servers") stops routing here before the server closes.
 */
export class DrainState {
  draining = false;
}
