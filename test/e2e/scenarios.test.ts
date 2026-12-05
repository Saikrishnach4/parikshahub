// Every implemented scenario, end to end, against the running stack
// (`docker compose run --rm tests test/e2e`). Each one injects its faults and
// then checks all ten invariants. E2E_SIZE caps the scale to keep the suite quick.
import { describe, expect, it } from 'vitest';
import { formatReport, runScenario } from '../../src/runner/scenario';
import { scenarios } from '../../src/runner/scenarios';
import { createCtx } from '../../src/runner/steps';

const cap = Number(process.env.E2E_SIZE ?? 1200);
const only = process.env.E2E_SCENARIOS ? process.env.E2E_SCENARIOS.split(',').map(Number) : undefined;

describe.sequential('scenarios against the live system', () => {
  for (const scenario of scenarios) {
    if (only && !only.includes(scenario.id)) continue;
    it(`scenario ${scenario.id}: ${scenario.title}`, async () => {
      const ctx = await createCtx(Number(process.env.E2E_SEED ?? 7), Math.min(cap, scenario.defaultSize), () => undefined);
      const report = await runScenario(ctx, scenario);
      console.log(formatReport(report));
      expect(report.error).toBeUndefined();
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.invariants.filter((i) => i.verdict === 'FAIL')).toEqual([]);
    }, 30 * 60_000);
  }
});
