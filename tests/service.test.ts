import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirSync } from './remove-dir.js';

import { parseArgs, prepareTuiEnv, resolveBridgePid } from '../src/index.js';
import { Service } from '../src/service-server.js';
import { findLiveService, findService, findServiceStatus, servicePath } from '../src/service.js';

/**
 * The service process: one process, one `BridgeServer` per agent, one port each.
 *
 * ★ This is the shape the whole branch exists for, and until now NOTHING tested it. The thirteen
 * real-TUI modes in the gate all drive a `serve` or a `--standalone` bridge — a single server in a
 * single process — so every one of them would have stayed green if the service were broken outright.
 * What follows is what the gate could not see.
 */

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

const services: Service[] = [];
const tempDirs: string[] = [];

const originalState = process.env['OPENCODE_ACP_CLIENT_STATE'];
const originalMap = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];

afterEach(async () => {
  while (services.length > 0) await services.pop()?.shutdown('test cleanup');
  while (tempDirs.length > 0) removeDirSync(tempDirs.pop()!);
  if (originalState === undefined) delete process.env['OPENCODE_ACP_CLIENT_STATE'];
  else process.env['OPENCODE_ACP_CLIENT_STATE'] = originalState;
  if (originalMap === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
  else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = originalMap;
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** An isolated state directory per test: `service.json` is a single file per machine. */
function isolate(): void {
  process.env['OPENCODE_ACP_CLIENT_STATE'] = scratch('oac-service-state-');
  process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = join(scratch('oac-service-map-'), 'sessions.json');
}

async function startService(): Promise<{ service: Service; url: string }> {
  return startServiceWithClientVersion(undefined);
}

async function startServiceWithClientVersion(
  clientVersion: string | undefined,
): Promise<{ service: Service; url: string }> {
  isolate();
  const service = new Service({
    host: '127.0.0.1',
    port: 0,
    version: '0.0.0-test',
    ...(clientVersion ? { clientVersion } : {}),
    onLog: () => undefined,
  });
  services.push(service);
  const address = await service.listen();
  return { service, url: `http://${address.host}:${address.port}` };
}

interface Endpoint {
  agent: string;
  host: string;
  port: number;
  directory: string;
  pid: number;
}

/** Ask the service for an agent's bridge and answer the endpoint it names. */
async function askForAgent(
  url: string,
  name: string,
  directory: string,
  extra: Record<string, unknown> = {},
): Promise<Endpoint> {
  const response = await fetch(`${url}/agents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: process.execPath, args: [FAKE_AGENT], directory, name, ...extra }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Endpoint;
}

// ★ THE BRIDGE's health route answers `healthy` — the published spec forbids extras there, so a
// `ok` key never appears on it. The SERVICE's own `/health` is a different, internal surface and
// does answer `ok`. The first draft of this file used one name for both and three tests failed on
// `expected undefined to be true`, which is exactly the "confirm you are querying the field you
// think you are" trap: the port was right, the key was not.
const health = async (endpoint: Endpoint): Promise<{ healthy: boolean }> =>
  (await fetch(`http://${endpoint.host}:${endpoint.port}/api/health`)).json() as Promise<{
    healthy: boolean;
  }>;

describe('one service, several agents', () => {
  it('gives each agent its own port, and both answer', async () => {
    const { url } = await startService();
    const alpha = await askForAgent(url, 'alpha', scratch('oac-alpha-'));
    const beta = await askForAgent(url, 'beta', scratch('oac-beta-'));

    // ★ The whole point of `agents` in `service.json`: ACP is one connection per agent program, so
    // a service cannot answer on one port. Two agents means two ports.
    expect(alpha.port).not.toBe(beta.port);
    expect((await health(alpha)).healthy).toBe(true);
    expect((await health(beta)).healthy).toBe(true);
    // And one process owns both.
    expect(alpha.pid).toBe(beta.pid);
    expect(alpha.pid).toBe(process.pid);
  });

  it('answers /health with every agent it is serving', async () => {
    const { url } = await startService();
    await askForAgent(url, 'alpha', scratch('oac-alpha-'));
    await askForAgent(url, 'beta', scratch('oac-beta-'));
    const listing = (await (await fetch(`${url}/health`)).json()) as { ok: boolean; agents: string[] };
    expect(listing.ok).toBe(true);
    expect([...listing.agents].sort()).toEqual(['alpha', 'beta']);
  });

  it('reuses the port an agent already has instead of starting a second bridge', async () => {
    const { url } = await startService();
    const dir = scratch('oac-reuse-');
    const first = await askForAgent(url, 'alpha', dir);
    const second = await askForAgent(url, 'alpha', dir);
    expect(second.port).toBe(first.port);
  });

  it('answers /api/info with the client version the service was given, not the fallback', async () => {
    // ★ Measured on the owner's machine: `oc-acp-client -- dsh --profile fish` printed
    // "Server at … has version 2.1.0; this client is 2.4.1" — every launch, for every service user.
    // `serve` passes the OPENCODE version it resolved (the TUI compares it against its own), but a
    // bridge the service started passed nothing and fell back to `CLIENT_VERSION_HINT`, a `'2.1.0'`
    // constant from 2024. `routes.test.ts` already pins the `serve` path; this is the service path,
    // which had no test at all and therefore drifted.
    const { url } = await startServiceWithClientVersion('9.9.9');
    const alpha = await askForAgent(url, 'alpha', scratch('oac-alpha-'));
    const info = (await (await fetch(`http://${alpha.host}:${alpha.port}/api/info`)).json()) as {
      version?: unknown;
    };
    expect(info.version).toBe('9.9.9');
  });

  it('falls back to the hint only when no version was supplied', async () => {
    // The fallback is honest when nothing better is known (a machine with no opencode), and it is
    // what `serve` answers in the same situation — but it must be REACHED deliberately, never by
    // forgetting to pass the version through.
    const { url } = await startService();
    const alpha = await askForAgent(url, 'alpha', scratch('oac-alpha-'));
    const info = (await (await fetch(`http://${alpha.host}:${alpha.port}/api/info`)).json()) as {
      version?: string;
    };
    expect(typeof info.version).toBe('string');
    expect(info.version?.length).toBeGreaterThan(0);
  });

  it('keeps two agents on one service apart — separate workspaces, separate sessions', async () => {
    const { url } = await startService();
    const dirA = scratch('oac-a-');
    const dirB = scratch('oac-b-');
    const alpha = await askForAgent(url, 'alpha', dirA);
    const beta = await askForAgent(url, 'beta', dirB);
    const base = (e: Endpoint): string => `http://${e.host}:${e.port}`;

    const created = await fetch(`${base(alpha)}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const sessionId = ((await created.json()) as { data: { id: string } }).data.id;

    const alphaLocation = (await (await fetch(`${base(alpha)}/api/location`)).json()) as {
      directory: string;
    };
    const betaLocation = (await (await fetch(`${base(beta)}/api/location`)).json()) as {
      directory: string;
    };
    expect(alphaLocation.directory).toBe(dirA);
    expect(betaLocation.directory).toBe(dirB);

    // B's own list must not already carry A's session. (Asking B for that id directly WOULD adopt
    // it — that is the designed resume path, not leakage — so the list is what this asserts.)
    const betaList = (await (await fetch(`${base(beta)}/api/session`)).json()) as {
      data: Array<{ id: string }>;
    };
    expect(betaList.data.map((row) => row.id)).not.toContain(sessionId);
  });
});

describe('service.json', () => {
  const record = (): Record<string, unknown> =>
    JSON.parse(readFileSync(servicePath(), 'utf8')) as Record<string, unknown>;

  it('is written with opencode field names plus the agents map', async () => {
    const { url } = await startService();
    const alpha = await askForAgent(url, 'alpha', scratch('oac-alpha-'));

    const written = record();
    // ★ opencode's own spelling, field for field — a reader that knows its `service.json` needs no
    // new code to read ours.
    // `password` is written only when the service was given one (`serve` generates it; this test
    // does not). Everything ELSE is opencode's spelling, and that is what this asserts.
    expect(Object.keys(written).sort()).toEqual(['agents', 'id', 'pid', 'url', 'version'].sort());
    expect(written['pid']).toBe(process.pid);
    expect(written['version']).toBe('0.0.0-test');
    expect(typeof written['id']).toBe('string');
    expect(String(written['url'])).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // `agents` is the one addition, and it names the port this agent's bridge answers on.
    expect(written['agents']).toEqual({ alpha: `http://${alpha.host}:${alpha.port}` });
  });

  it('lists every agent once the second one is asked for', async () => {
    const { url } = await startService();
    const alpha = await askForAgent(url, 'alpha', scratch('oac-alpha-'));
    const beta = await askForAgent(url, 'beta', scratch('oac-beta-'));
    expect(record()['agents']).toEqual({
      alpha: `http://${alpha.host}:${alpha.port}`,
      beta: `http://${beta.host}:${beta.port}`,
    });
  });

  it('is found again through the same lookup a client uses', async () => {
    const { url } = await startService();
    const found = findService();
    expect(found?.alive).toBe(true);
    expect(found?.record.pid).toBe(process.pid);
    expect(found?.record.url).toBe(record()['url']);
    // The port the service actually bound, not the 0 it was asked for.
    expect(new URL(String(found?.record.url)).port).toBe(new URL(url).port);
  });

  it('registers the isolated TUI service.json with the bridge pid matching /api/info', async () => {
    const { url } = await startService();
    const alpha = await askForAgent(url, 'alpha', scratch('oac-alpha-'));
    const bridgeUrl = `http://${alpha.host}:${alpha.port}`;
    const info = (await (await fetch(`${bridgeUrl}/api/info`)).json()) as { pid: number };

    const pidFromEndpoint = await resolveBridgePid(bridgeUrl, alpha.pid);
    const pidFromInfo = await resolveBridgePid(bridgeUrl, undefined);
    expect(pidFromEndpoint).toBe(info.pid);
    expect(pidFromInfo).toBe(info.pid);

    const env = prepareTuiEnv(parseArgs(['--', process.execPath, FAKE_AGENT]), 'opencode', bridgeUrl, {
      pid: pidFromEndpoint,
    });
    expect(env).toBeDefined();
    const tuiReg = JSON.parse(
      readFileSync(join(env!['XDG_STATE_HOME']!, 'opencode', 'service.json'), 'utf8'),
    ) as { url: string; pid: number };
    expect(tuiReg).toEqual({ url: bridgeUrl, pid: info.pid });
  });
});

describe('a bridge that misbehaves must not take the service with it', () => {
  it('survives an uncaught exception from one agent and keeps serving the other', async () => {
    const { url } = await startService();
    const alpha = await askForAgent(url, 'alpha', scratch('oac-alpha-'));
    const beta = await askForAgent(url, 'beta', scratch('oac-beta-'));

    // ★ The price of merging the daemons into one process, and the guard that pays it. Before, the
    // OS isolated them: a crash in alpha's daemon was a dead child and beta never noticed. Now one
    // unhandled rejection would end the process and every other agent's session with it.
    process.emit('uncaughtException', new Error('alpha blew up'));
    process.emit('unhandledRejection', new Error('alpha blew up again'), Promise.resolve());
    await new Promise((done) => setTimeout(done, 100));

    // Both still answer: the guard logs and never exits.
    expect((await health(alpha)).healthy).toBe(true);
    expect((await health(beta)).healthy).toBe(true);
    expect((await (await fetch(`${url}/health`)).json()) as { ok: boolean }).toMatchObject({
      ok: true,
    });
  });

  it('stops every bridge on shutdown, and forgets the record', async () => {
    const { url, service } = await startService();
    const alpha = await askForAgent(url, 'alpha', scratch('oac-alpha-'));
    const beta = await askForAgent(url, 'beta', scratch('oac-beta-'));

    await service.shutdown('test');

    // Neither port answers any more: the bridges were closed, not merely forgotten.
    for (const endpoint of [alpha, beta]) {
      await expect(
        fetch(`http://${endpoint.host}:${endpoint.port}/api/health`, {
          signal: AbortSignal.timeout(2000),
        }),
      ).rejects.toThrow();
    }
    // And `service.json` is gone, so the next launch does not think a service is running.
    expect(findService()).toBeUndefined();
  });
});

describe('stale service.json with a reused live pid', () => {
  /** Reserve an unused localhost port and release it so connecting yields ECONNREFUSED. */
  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    await new Promise<void>((done) => server.close(() => done()));
    return port;
  }

  it('returns the live service when /api/info answers with the registered pid', async () => {
    const { url } = await startService();
    const found = await findLiveService();
    expect(found?.alive).toBe(true);
    expect(found?.record.pid).toBe(process.pid);
    expect(found?.record.url).toBe(url);
  });

  it('rejects and removes a stale service.json whose pid is alive but url refuses connections', async () => {
    isolate();
    const port = await closedPort();
    writeFileSync(
      servicePath(),
      JSON.stringify({
        id: 'stale-after-reboot',
        version: '0.0.0-test',
        url: `http://127.0.0.1:${port}`,
        pid: process.pid,
      }),
    );

    // PID-only lookup is fooled by the recycled PID; liveness-checked lookup is not.
    expect(findService()?.record.pid).toBe(process.pid);
    expect(await findLiveService()).toBeUndefined();
    expect(findService()).toBeUndefined();
  });

  it('rejects and removes a stale service.json when /api/info answers with a different pid', async () => {
    isolate();
    const decoy = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.0.0-test', pid: process.pid + 12345 }));
    });
    await new Promise<void>((done) => decoy.listen(0, '127.0.0.1', done));
    try {
      const addr = decoy.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      writeFileSync(
        servicePath(),
        JSON.stringify({
          id: 'stale-wrong-pid',
          version: '0.0.0-test',
          url: `http://127.0.0.1:${port}`,
          pid: process.pid,
        }),
      );

      expect(await findLiveService()).toBeUndefined();
      expect(findService()).toBeUndefined();
    } finally {
      await new Promise<void>((done) => decoy.close(() => done()));
    }
  });

  it('preserves service.json when the /api/info probe times out transiently', async () => {
    isolate();
    const stalled = createServer((_req, _res) => {
      // Intentionally never responds so AbortSignal.timeout fires.
    });
    await new Promise<void>((done) => stalled.listen(0, '127.0.0.1', done));
    try {
      const addr = stalled.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      writeFileSync(
        servicePath(),
        JSON.stringify({
          id: 'busy-live-service',
          version: '0.0.0-test',
          url: `http://127.0.0.1:${port}`,
          pid: process.pid,
        }),
      );

      const status = await findServiceStatus(process.env, 100);
      expect(status.status).toBe('timeout');
      if (status.status === 'timeout') {
        expect(status.entry.record.id).toBe('busy-live-service');
      }
      expect(await findLiveService(process.env, 100)).toBeUndefined();
      // Registration must survive a transient timeout so a busy service is not orphaned.
      expect(findService()?.record.id).toBe('busy-live-service');
    } finally {
      stalled.closeAllConnections();
      await new Promise<void>((done) => stalled.close(() => done()));
    }
  });

  it('rejects and removes a stale service.json on 3xx redirect or mismatched version', async () => {
    isolate();
    let mode: 'redirect' | 'version' | 'missing-version' = 'redirect';
    const decoy = createServer((_req, res) => {
      if (mode === 'redirect') {
        res.writeHead(302, { location: '/other' });
        res.end();
        return;
      }
      if (mode === 'missing-version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pid: process.pid }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '9.9.9-wrong', pid: process.pid }));
    });
    await new Promise<void>((done) => decoy.listen(0, '127.0.0.1', done));
    try {
      const addr = decoy.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const write = (id: string) =>
        writeFileSync(
          servicePath(),
          JSON.stringify({
            id,
            version: '0.0.0-test',
            url: `http://127.0.0.1:${port}`,
            pid: process.pid,
          }),
        );

      write('stale-redirect');
      expect((await findServiceStatus()).status).toBe('stale');
      expect(findService()).toBeUndefined();

      mode = 'version';
      write('stale-version');
      expect((await findServiceStatus()).status).toBe('stale');
      expect(findService()).toBeUndefined();

      // Missing/non-string body.version is stale even when record.version is omitted.
      mode = 'missing-version';
      writeFileSync(
        servicePath(),
        JSON.stringify({ id: 'no-record-ver', url: `http://127.0.0.1:${port}`, pid: process.pid }),
      );
      expect((await findServiceStatus()).status).toBe('stale');
      expect(findService()).toBeUndefined();
    } finally {
      await new Promise<void>((done) => decoy.close(() => done()));
    }
  });

  it('does not delete a replacement service.json whose id or version changed during a stale probe', async () => {
    isolate();
    let port = 0;
    let replacement: { id: string; version: string } = { id: 'fresh-service-id', version: '0.0.0-test' };
    const decoy = createServer((_req, res) => {
      writeFileSync(
        servicePath(),
        JSON.stringify({
          id: replacement.id,
          version: replacement.version,
          url: `http://127.0.0.1:${port}`,
          pid: process.pid,
        }),
      );
      res.writeHead(503);
      res.end('stale');
    });
    await new Promise<void>((done) => decoy.listen(0, '127.0.0.1', done));
    const addr = decoy.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const seed = () =>
        writeFileSync(
          servicePath(),
          JSON.stringify({
            id: 'old-service-id',
            version: '0.0.0-test',
            url: `http://127.0.0.1:${port}`,
            pid: process.pid,
          }),
        );

      seed();
      expect((await findServiceStatus()).status).toBe('stale');
      expect(findService()?.record.id).toBe('fresh-service-id');

      replacement = { id: 'old-service-id', version: '9.9.9-upgraded' };
      seed();
      expect((await findServiceStatus()).status).toBe('stale');
      expect(findService()?.record.version).toBe('9.9.9-upgraded');
    } finally {
      await new Promise<void>((done) => decoy.close(() => done()));
    }
  });
});
