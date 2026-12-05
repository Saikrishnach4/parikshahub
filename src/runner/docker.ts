// Stops and starts compose services through the Docker Engine API, for scenario 12
// ("lookups keep working with the scoring services stopped"). Needs the Docker socket
// mounted into the runner container (see docker-compose.yml); local test tooling only.
import http from 'node:http';

const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';

function dockerApi(method: string, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCKET, method, path }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        let body: any = text;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          // some endpoints (for example /_ping) answer plain text
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function containersOf(service: string): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.service=${service}`] }));
  const res = await dockerApi('GET', `/containers/json?all=true&filters=${filters}`);
  return (res.body as Array<{ Id: string }>).map((c) => c.Id);
}

export async function dockerAvailable(): Promise<boolean> {
  try {
    return (await dockerApi('GET', '/_ping')).status === 200;
  } catch {
    return false;
  }
}

export async function stopServices(services: string[]): Promise<void> {
  for (const s of services) for (const id of await containersOf(s)) await dockerApi('POST', `/containers/${id}/stop?t=2`);
}

export async function startServices(services: string[]): Promise<void> {
  for (const s of services) for (const id of await containersOf(s)) await dockerApi('POST', `/containers/${id}/start`);
}
