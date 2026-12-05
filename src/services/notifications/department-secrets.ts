// Each department has its own signing secret. For the demo we derive it from a
// seed so the department simulator knows it too; in production each secret is
// generated randomly, stored in a secret manager and shared once with the department.
import { createHash } from 'node:crypto';

export function departmentSecret(seed: string, departmentCode: string): string {
  return createHash('sha256').update(`${seed}:${departmentCode}`).digest('hex');
}
