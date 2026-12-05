// Tiny API client: every call goes through the gateway with the saved token.
export interface Session {
  token: string;
  role: string;
  userId: string;
  applicantId?: string;
  rollNo?: string;
  departmentCode?: string;
  hubCode?: string;
}

export function getSession(): Session | null {
  const raw = localStorage.getItem('ph-session');
  return raw ? (JSON.parse(raw) as Session) : null;
}

export function saveSession(s: Session | null): void {
  if (s) localStorage.setItem('ph-session', JSON.stringify(s));
  else localStorage.removeItem('ph-session');
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const session = getSession();
  const headers: Record<string, string> = {};
  if (session) headers.authorization = `Bearer ${session.token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(data.message ?? data.error ?? `HTTP ${res.status}`);
  return data as T;
}

export async function login(username: string, password: string): Promise<Session> {
  const res = await api<{ token: string; caller: Omit<Session, 'token'> }>('POST', '/auth/login', { username, password });
  const session = { token: res.token, ...res.caller };
  saveSession(session);
  return session;
}
