// Demo staff logins, one per role, created on startup (disable with DEMO_USERS=false).
// The password is a demo value for a local or demo deployment, not a secret.
import bcrypt from 'bcryptjs';
import type { Db } from '../../lib/db';
import { staffUsers } from './schema';

export function demoStaff(): Array<{ username: string; role: string; departmentCode?: string; hubCode?: string }> {
  const users: Array<{ username: string; role: string; departmentCode?: string; hubCode?: string }> = [
    { username: 'controller', role: 'controller' },
    { username: 'expert', role: 'expert' },
    { username: 'reviewer', role: 'reviewer' },
    { username: 'helpdesk', role: 'helpdesk' },
  ];
  for (let i = 1; i <= 40; i++) {
    const code = `DEPT${String(i).padStart(2, '0')}`;
    users.push({ username: `dept-${code}`, role: 'department', departmentCode: code });
  }
  for (let i = 1; i <= 30; i++) {
    const code = `H${String(i).padStart(2, '0')}`;
    users.push({ username: `hub-${code}`, role: 'hub', hubCode: code });
  }
  return users;
}

export async function ensureDemoStaff(db: Db): Promise<void> {
  const hash = await bcrypt.hash(process.env.DEMO_PASSWORD ?? 'demo1234', 8);
  await db
    .insert(staffUsers)
    .values(demoStaff().map((u) => ({ ...u, passwordHash: hash })))
    .onConflictDoNothing();
}
