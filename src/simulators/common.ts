// Shared bits for the simulators: a fault switchboard and the shared clock.
import express from 'express';
import { SharedClock } from '../lib/clock';
import { SeededRandom } from '../lib/rand';
import { createApp } from '../lib/http';
import { createRedis } from '../lib/redis';

export interface Simulator<F> {
  app: express.Express;
  faults: F;
  clock: SharedClock;
  /** Seeded, so fault injection repeats exactly for the same seed. Set with POST /faults {"seed": n}. */
  random: () => number;
}

/**
 * Every simulator exposes:
 *   GET  /faults   current failure switches
 *   POST /faults   change some switches, e.g. {"dropRate": 0.02}
 *   POST /reset    forget all state and restore default switches
 */
export async function createSimulator<F extends object>(defaults: F, onReset: () => void): Promise<Simulator<F>> {
  const app = createApp();
  app.use(express.raw({ type: 'application/octet-stream', limit: '10mb' }));
  const faults = { ...defaults };
  const clock = new SharedClock(createRedis());
  await clock.start();
  let rng = new SeededRandom(1);
  const random = () => rng.next();
  app.get('/faults', (_req, res) => {
    res.json(faults);
  });
  app.post('/faults', (req, res) => {
    const { seed, ...switches } = req.body ?? {};
    if (seed !== undefined) rng = new SeededRandom(Number(seed));
    Object.assign(faults, switches);
    res.json(faults);
  });
  app.post('/reset', (_req, res) => {
    Object.assign(faults, defaults);
    rng = new SeededRandom(1);
    onReset();
    res.json({ ok: true });
  });
  return { app, faults, clock, random };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
