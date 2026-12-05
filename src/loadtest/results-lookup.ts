// Load test for result day: many candidates looking up their result at once.
//   node dist/loadtest/results-lookup.js [--seed 42] [--size 600] [--connections 100] [--duration 30] [--target http://gateway:8080]
// It uses the roll numbers and dates of birth of the seeded demo data, so run `runner demo` first.
import autocannon from 'autocannon';
import { mkdirSync, writeFileSync } from 'node:fs';
import { env } from '../lib/config';
import { buildWorld } from '../runner/world';

function flag(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function main() {
  const seed = Number(flag('seed', '42'));
  const size = Number(flag('size', '600'));
  const target = flag('target', env('PLATFORM_URL', 'http://localhost:8080'));
  const connections = Number(flag('connections', '100'));
  const duration = Number(flag('duration', '30'));
  const people = buildWorld(seed, size).applicants;

  let next = 0;
  const result = await autocannon({
    url: target,
    connections,
    duration,
    requests: [
      {
        method: 'GET',
        setupRequest: (req) => {
          const a = people[next++ % people.length];
          return { ...req, path: `/api/lookup/results/${a.rollNo}?dob=${a.dob}` };
        },
      },
    ],
  });

  const summary = {
    target,
    connections,
    durationSeconds: duration,
    requests: result.requests.total,
    requestsPerSecond: { average: result.requests.average, max: result.requests.max },
    latencyMs: { p50: result.latency.p50, p90: result.latency.p90, p99: result.latency.p99, max: result.latency.max },
    non2xx: result.non2xx,
    errors: result.errors,
    timeouts: result.timeouts,
  };
  console.log(JSON.stringify(summary, null, 2));
  mkdirSync('reports', { recursive: true });
  writeFileSync(`reports/loadtest-${Date.now()}.json`, JSON.stringify(summary, null, 2));
  process.exit(result.errors + result.timeouts + result.non2xx > 0 ? 1 : 0);
}

void main();
