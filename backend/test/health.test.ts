import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { DrainState } from '../src/lib/drain-state.js';
import { createHarness, type Harness } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => h.close());

describe('readiness drain', () => {
  it('answers ready until the replica starts draining, while liveness stays up', async () => {
    const drain = new DrainState();
    const api = supertest(createApp(h.ctx, { drain }));

    await api.get('/readyz').expect(200, { mongo: true, redis: true });

    drain.draining = true;
    await api.get('/readyz').expect(503, { draining: true });
    await api.get('/healthz').expect(200);
  });

  it('bounds SHUTDOWN_DRAIN_SECONDS and defaults it to 0', () => {
    const base = { NODE_ENV: 'test', MONGODB_URI: 'mongodb://x' };
    expect(loadEnv(base).SHUTDOWN_DRAIN_SECONDS).toBe(0);
    expect(loadEnv({ ...base, SHUTDOWN_DRAIN_SECONDS: '10' }).SHUTDOWN_DRAIN_SECONDS).toBe(10);
    expect(() => loadEnv({ ...base, SHUTDOWN_DRAIN_SECONDS: '61' })).toThrow();
    expect(loadEnv({ ...base, INSTANCE_ID: 'e3-a' }).INSTANCE_ID).toBe('e3-a');
  });
});
