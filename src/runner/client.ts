// A small HTTP client for the platform (through the gateway) and the simulators.
import { env } from '../lib/config';

export class ApiError extends Error {
  constructor(readonly status: number, readonly body: unknown, readonly path: string) {
    super(`${status} from ${path}: ${JSON.stringify(body).slice(0, 300)}`);
  }
}

export class Platform {
  private tokens = new Map<string, string>();

  constructor(readonly baseUrl = env('PLATFORM_URL', 'http://localhost:8080')) {}

  async login(username: string, password: string): Promise<string> {
    const cached = this.tokens.get(username);
    if (cached) return cached;
    const res = await this.call('POST', '/api/auth/login', { username, password });
    const token = (res as { token: string }).token;
    this.tokens.set(username, token);
    return token;
  }

  forget(): void {
    this.tokens.clear();
  }

  async call<T = any>(method: string, path: string, body?: unknown, token?: string, raw?: Buffer): Promise<T> {
    const res = await this.request(method, path, body, token, raw);
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    if (!res.ok) throw new ApiError(res.status, parsed, path);
    return parsed as T;
  }

  /** Like call() but returns the status instead of throwing. */
  async try<T = any>(method: string, path: string, body?: unknown, token?: string, raw?: Buffer): Promise<{ status: number; body: T }> {
    const res = await this.request(method, path, body, token, raw);
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
  }

  private request(method: string, path: string, body?: unknown, token?: string, raw?: Buffer) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (raw) headers['content-type'] = 'application/octet-stream';
    else if (body !== undefined) headers['content-type'] = 'application/json';
    return fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: raw ? new Uint8Array(raw) : body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
  }
}

export class Sim {
  constructor(readonly baseUrl: string) {}

  async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) throw new ApiError(res.status, text, path);
    return (text ? JSON.parse(text) : {}) as T;
  }

  faults(switches: Record<string, unknown>) {
    return this.call('POST', '/faults', switches);
  }

  reset() {
    return this.call('POST', '/reset');
  }
}

export function sims() {
  return {
    gateway: new Sim(env('SIM_GATEWAY_URL', 'http://localhost:4001')),
    sms: new Sim(env('SIM_SMS_URL', 'http://localhost:4002')),
    whatsapp: new Sim(env('SIM_WHATSAPP_URL', 'http://localhost:4003')),
    department: new Sim(env('SIM_DEPARTMENT_URL', 'http://localhost:4004')),
  };
}
