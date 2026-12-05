// What a scenario returns: its own checks plus the ten invariants.
import { checkAll, type CheckOptions, type InvariantResult } from './invariants';
import type { Ctx } from './steps';

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ScenarioReport {
  id: number;
  title: string;
  passed: boolean;
  checks: Check[];
  invariants: InvariantResult[];
  durationMs: number;
  error?: string;
}

export interface Scenario {
  id: number;
  title: string;
  /** Scale used by default; the brief's numbers are scaled down for one machine (see docs). */
  defaultSize: number;
  run: (ctx: Ctx, checks: Checks) => Promise<CheckOptions>;
}

export class Checks {
  readonly list: Check[] = [];

  expect(name: string, ok: boolean, detail = ''): void {
    this.list.push({ name, ok, detail });
  }
}

export async function runScenario(ctx: Ctx, scenario: Scenario): Promise<ScenarioReport> {
  const started = Date.now();
  const checks = new Checks();
  try {
    const opts = await scenario.run(ctx, checks);
    const invariants = await checkAll(ctx, opts);
    const passed = checks.list.every((c) => c.ok) && invariants.every((i) => i.verdict !== 'FAIL');
    return { id: scenario.id, title: scenario.title, passed, checks: checks.list, invariants, durationMs: Date.now() - started };
  } catch (err) {
    return { id: scenario.id, title: scenario.title, passed: false, checks: checks.list, invariants: [], durationMs: Date.now() - started, error: err instanceof Error ? err.stack ?? err.message : String(err) };
  }
}

export function formatReport(r: ScenarioReport): string {
  const lines = [`\n=== Scenario ${r.id}: ${r.title} -> ${r.passed ? 'PASS' : 'FAIL'} (${(r.durationMs / 1000).toFixed(1)} s)`];
  for (const c of r.checks) lines.push(`  [${c.ok ? 'ok' : 'FAIL'}] ${c.name}${c.detail ? ` - ${c.detail}` : ''}`);
  for (const i of r.invariants) lines.push(`  invariant ${i.id} ${i.verdict.padEnd(4)} ${i.name}: ${i.detail}`);
  if (r.error) lines.push(`  ERROR: ${r.error}`);
  return lines.join('\n');
}
