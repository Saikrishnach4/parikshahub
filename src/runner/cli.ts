// Scenario runner.
//   runner list
//   runner scenario <n> [--seed 42] [--size N]
//   runner all [--seed 42]            (every scenario at its default size)
//   runner demo [--seed 42] [--size 600]   (a populated system to click around in)
import { writeFileSync, mkdirSync } from 'node:fs';
import { demo } from './demo';
import { formatReport, runScenario, type ScenarioReport } from './scenario';
import { scenarios } from './scenarios';
import { createCtx } from './steps';

function flag(name: string, fallback?: number): number | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
}

async function main() {
  const [command, arg] = process.argv.slice(2);
  const seed = flag('seed', 42)!;
  if (command === 'list' || !command) {
    for (const s of scenarios) console.log(`${String(s.id).padStart(2)}  ${s.title} (default size ${s.defaultSize})`);
    return;
  }
  if (command === 'demo') {
    await demo(seed, flag('size', 600)!);
    return;
  }
  const chosen = command === 'all' ? scenarios : scenarios.filter((s) => s.id === Number(arg));
  if (chosen.length === 0) throw new Error(`No scenario ${arg}. Try: runner list`);
  const reports: ScenarioReport[] = [];
  for (const scenario of chosen) {
    const ctx = await createCtx(seed, flag('size', scenario.defaultSize)!, (m) => console.log(`  [s${scenario.id}] ${m}`));
    console.log(`\n>>> Scenario ${scenario.id}: ${scenario.title} (seed ${seed}, size ${ctx.world.size})`);
    const report = await runScenario(ctx, scenario);
    reports.push(report);
    console.log(formatReport(report));
  }
  mkdirSync('reports', { recursive: true });
  const file = `reports/scenarios-${command === 'all' ? 'all' : arg}-seed${seed}.json`;
  writeFileSync(file, JSON.stringify(reports, null, 2));
  console.log(`\n${reports.filter((r) => r.passed).length}/${reports.length} scenarios passed. Report: ${file}`);
  process.exit(reports.every((r) => r.passed) ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
