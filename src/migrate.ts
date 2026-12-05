// Applies each service's migrations to its own database, then exits.
// Runs once as the `migrate` container before any service starts.
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';

const services = ['registration', 'payments', 'exam', 'scanning', 'scoring', 'lookup', 'notifications'];

async function main() {
  const host = process.env.PGHOST ?? 'localhost';
  for (const svc of services) {
    const folder = path.join(__dirname, '..', 'drizzle', svc);
    if (!existsSync(folder)) continue;
    const pool = new Pool({ connectionString: `postgres://${svc}:${svc}-local@${host}:5432/${svc}` });
    await migrate(drizzle(pool), { migrationsFolder: folder });
    await pool.end();
    console.log(`migrated ${svc}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
