// Scanning hub simulator as a service, for manual demos:
//   POST /upload {hubCode, batchId, sheets: PaperSheet[], questions, faults}
// The scenario runner uses hub-client.ts directly with the same code.
import { env } from '../lib/config';
import { finish, listen } from '../lib/http';
import { Platform } from '../runner/client';
import { createSimulator } from './common';
import { uploadBatch } from './hub-client';

async function main() {
  const platform = new Platform(env('PLATFORM_URL', 'http://gateway:8080'));
  const { app } = await createSimulator({}, () => platform.forget());
  app.post('/upload', async (req, res) => {
    const { hubCode, batchId, sheets, questions, faults } = req.body;
    const token = await platform.login(`hub-${hubCode}`, env('DEMO_PASSWORD', 'demo1234'));
    res.json(await uploadBatch(platform, token, batchId, sheets, Number(questions ?? 150), faults ?? {}));
  });
  finish(app);
  await listen(app, Number(process.env.PORT ?? 4005));
}

void main();
