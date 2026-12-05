// Recruiting department endpoint simulator. Verifies every notification's
// signature exactly as a real department should (see docs/events.md), and can
// be switched "down" per department.
import { env } from '../lib/config';
import { isFresh, verify } from '../lib/hmac';
import { finish, listen } from '../lib/http';
import { departmentSecret } from '../services/notifications/department-secrets';
import { createSimulator } from './common';

interface Received {
  eventId: string;
  revisionNo: number;
  added: string[];
  removed: string[];
  selectedCount: number;
}

const received = new Map<string, Received[]>();
const stats = { accepted: 0, rejectedDown: 0, badSignature: 0, duplicates: 0 };

async function main() {
  const master = env('DEPARTMENT_SECRET_SEED', 'local-department-seed');
  const sim = await createSimulator({ down: [] as string[], rejectAll: false }, () => {
    received.clear();
    Object.keys(stats).forEach((k) => ((stats as Record<string, number>)[k] = 0));
  });
  const { app, faults, clock } = sim;

  app.post('/hooks/:dept', (req, res) => {
    const dept = req.params.dept;
    if (faults.rejectAll || faults.down.includes(dept)) {
      stats.rejectedDown += 1;
      res.status(503).json({ error: 'department server down' });
      return;
    }
    const body = JSON.stringify(req.body);
    const timestamp = req.header('x-ph-timestamp') ?? '';
    const ok = isFresh(timestamp, clock.now()) && verify(departmentSecret(master, dept), timestamp, body, req.header('x-ph-signature') ?? '');
    if (!ok) {
      stats.badSignature += 1;
      res.status(401).json({ error: 'bad signature' });
      return;
    }
    const eventId = req.header('x-ph-event-id') ?? '';
    const list = received.get(dept) ?? [];
    if (list.some((r) => r.eventId === eventId)) {
      stats.duplicates += 1; // a department deduplicates by event ID
    } else {
      list.push({
        eventId,
        revisionNo: req.body.revisionNo,
        added: req.body.added,
        removed: req.body.removed,
        selectedCount: req.body.selected.length,
      });
      received.set(dept, list);
      stats.accepted += 1;
    }
    res.json({ ok: true });
  });

  app.get('/received/:dept', (req, res) => {
    res.json(received.get(req.params.dept) ?? []);
  });

  app.get('/ledger', (_req, res) => {
    res.json({ ...stats, departments: Object.fromEntries([...received.entries()].map(([d, l]) => [d, l.map((r) => r.revisionNo)])) });
  });

  finish(app);
  await listen(app, Number(process.env.PORT ?? 4004));
}

void main();
