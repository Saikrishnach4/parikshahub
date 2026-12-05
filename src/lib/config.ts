// Reads configuration from environment variables.
// Every value has a safe local default so `docker compose up` works with no .env file.
// None of these defaults are real secrets: they only protect a local demo.

export function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) throw new Error(`${name} must be an integer, got "${raw}"`);
  return parsed;
}

export const config = {
  rabbitUrl: () => env('RABBIT_URL', 'amqp://ph:ph@localhost:5672'),
  redisUrl: () => env('REDIS_URL', 'redis://localhost:6379'),
  s3: () => ({
    endpoint: env('S3_ENDPOINT', 'http://localhost:9000'),
    publicEndpoint: env('S3_PUBLIC_ENDPOINT', env('S3_ENDPOINT', 'http://localhost:9000')),
    accessKey: env('S3_ACCESS_KEY', 'phminio'),
    secretKey: env('S3_SECRET_KEY', 'phminio-local-only'),
    bucket: env('S3_BUCKET', 'parikshahub'),
  }),
  // Allows the scenario runner to wipe state. Never enabled in a real deployment.
  allowReset: () => env('ALLOW_RESET', 'false') === 'true',
};
