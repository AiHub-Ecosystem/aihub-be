import Fastify, { type FastifyInstance } from 'fastify';

import type { ProcessPressurePort } from '@/modules/gateway/admission/application/process-pressure/process-pressure.port';
import { registerProcessPressureGuard } from '@/modules/gateway/admission/presentation/process-pressure.hook';

const GRADE_PATH = '/v1/ielts/writing/task1/grade';
const LOGIN_PATH = '/v1/auth/login';
const STANDARD_PATH = '/v2/ielts/speaking/questions';

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly retryable: boolean;
    readonly retry_after_ms: number;
  };
}

class FixedPressure implements ProcessPressurePort {
  constructor(public active: boolean) {}

  hasActiveSignal(): boolean {
    return this.active;
  }
}

describe('registerProcessPressureGuard', () => {
  let app: FastifyInstance;
  let pressure: FixedPressure;
  let handled: number;
  let recorded: string[];

  beforeEach(async () => {
    handled = 0;
    recorded = [];
    pressure = new FixedPressure(false);
    app = Fastify();
    registerProcessPressureGuard(app, pressure, (kind, tier) => {
      recorded.push(`${kind}:${tier}`);
    });
    app.post(GRADE_PATH, async () => {
      handled += 1;
      return { ok: true };
    });
    app.post(LOGIN_PATH, async () => {
      handled += 1;
      return { ok: true };
    });
    app.get(STANDARD_PATH, async () => {
      handled += 1;
      return { ok: true };
    });
    app.get('/health', async () => {
      handled += 1;
      return { ok: true };
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('admits everything when no signal is active', async () => {
    const response = await app.inject({ method: 'POST', url: GRADE_PATH });

    expect(response.statusCode).toBe(200);
    expect(handled).toBe(1);
    expect(recorded).toEqual([]);
  });

  it('refuses best-effort work with a retryable 503', async () => {
    pressure.active = true;

    const response = await app.inject({ method: 'POST', url: GRADE_PATH });

    expect(response.statusCode).toBe(503);
    const body = JSON.parse(response.body) as ErrorBody;
    expect(body.error).toMatchObject({
      code: 'SERVICE_OVERLOADED',
      retryable: true,
    });
    expect(body.error.retry_after_ms).toBeGreaterThan(0);
    expect(response.headers['retry-after']).toBeDefined();
    expect(handled).toBe(0);
    expect(recorded).toEqual(['process_pressure:best-effort']);
  });

  it('keeps health probes and critical auth routes answering', async () => {
    pressure.active = true;

    const health = await app.inject({ method: 'GET', url: '/health' });
    const login = await app.inject({ method: 'POST', url: LOGIN_PATH });

    expect(health.statusCode).toBe(200);
    expect(login.statusCode).toBe(200);
    expect(handled).toBe(2);
    expect(recorded).toEqual([]);
  });

  it('leaves standard-tier control-plane work alone and attributes nothing', async () => {
    pressure.active = true;

    const response = await app.inject({ method: 'GET', url: STANDARD_PATH });

    expect(response.statusCode).toBe(200);
    expect(handled).toBe(1);
    expect(recorded).toEqual([]);
  });

  it('keeps refused while pressure is active and admits once it recovers', async () => {
    pressure.active = true;

    const refused = await app.inject({ method: 'POST', url: GRADE_PATH });
    pressure.active = false;
    const admitted = await app.inject({ method: 'POST', url: GRADE_PATH });

    expect(refused.statusCode).toBe(503);
    expect(admitted.statusCode).toBe(200);
    expect(recorded).toEqual(['process_pressure:best-effort']);
  });

  it('refuses a percent-encoded spelling of a refused route (#1591)', async () => {
    pressure.active = true;

    const response = await app.inject({
      method: 'POST',
      url: '/v1/ielts/writing/task1/%67rade',
    });

    expect(response.statusCode).toBe(503);
    expect(handled).toBe(0);
  });
});
