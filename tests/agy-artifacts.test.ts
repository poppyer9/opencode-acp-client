import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  AGY_ARTIFACT_PROVIDERS,
  getAgyArtifactContent,
  isAgyAgentCommand,
  listAgyArtifacts,
  readAgyArtifactView,
  resolveBrainArtifactRelPath,
} from '../src/agy-artifacts.js';
import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];

const tempDirs: string[] = [];

function makeTempDir(prefix = 'oac-agy-artifacts-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeBrainFile(
  appDataDir: string,
  uuid: string,
  relPath: string,
  content: string | Buffer,
  mtimeMs?: number,
): string {
  const target = join(appDataDir, 'brain', uuid, relPath);
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
  if (mtimeMs !== undefined) {
    const sec = mtimeMs / 1000;
    utimesSync(target, sec, sec);
  }
  return target;
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function startBridge(options?: {
  agyArtifactsDir?: string;
  typedCommand?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
}): Promise<{ url: string; dir: string }> {
  const dir = makeTempDir('oac-agy-art-ws-');
  const server = new BridgeServer({
    command: process.execPath,
    ...(options?.typedCommand ? { typedCommand: options.typedCommand } : {}),
    args: [FAKE_AGENT, ...(options?.extraArgs ?? [])],
    directory: dir,
    port: 0,
    env: options?.env,
    ...(options?.agyArtifactsDir !== undefined ? { agyArtifactsDir: options.agyArtifactsDir } : {}),
    onLog: () => {},
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return { url: `http://${host}:${port}`, dir };
}

function rawHttpGet(baseUrl: string, rawPath: string): Promise<{ status: number; body: string }> {
  const parsed = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpGet(
      { hostname: parsed.hostname, port: Number(parsed.port), path: rawPath },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
  });
}

function openSse(url: string): {
  events: Array<{ type: string; data: unknown }>;
  ready: Promise<void>;
  until: (predicate: (events: Array<{ type: string; data: unknown }>) => boolean, timeoutMs?: number) => Promise<void>;
  close: () => void;
} {
  const events: Array<{ type: string; data: unknown }> = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let incomingRes: IncomingMessage | undefined;
  let markReady = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const req = httpGet(`${url}/api/event`, (res) => {
    incomingRes = res;
    markReady();
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (dataLine) {
          try {
            events.push(JSON.parse(dataLine.slice(6)) as { type: string; data: unknown });
          } catch {
            /* ignore split */
          }
        }
        for (const wake of waiters.splice(0)) wake();
        idx = buffer.indexOf('\n\n');
      }
    });
  });
  req.on('error', () => {});
  return {
    events,
    ready,
    async until(predicate, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(events) && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      expect(predicate(events)).toBe(true);
    },
    close() {
      req.destroy();
      incomingRes?.destroy();
    },
  };
}

describe('agy-artifacts store', () => {
  it('lists agy-brain and agy-scratch artifacts sorted newest first, excludes .system_generated and *.metadata.json, and enriches title', async () => {
    const appDataDir = makeTempDir();
    const acpSessionId = '6961abad-30e0-4a1f-b31d-e64899504b81';
    const sessionID = 'ses_visible_1';

    expect(AGY_ARTIFACT_PROVIDERS).toEqual([
      { id: 'agy-brain', name: 'Antigravity Brain', capabilities: ['static'], default: true },
      { id: 'agy-scratch', name: 'Antigravity Scratch', capabilities: ['static'], default: false },
    ]);

    writeBrainFile(appDataDir, acpSessionId, 'task.md', '# Task\n- item\n', 1_700_000_001_000);
    writeBrainFile(
      appDataDir,
      acpSessionId,
      'implementation_plan.md',
      '# Plan\n',
      1_700_000_003_000,
    );
    writeBrainFile(
      appDataDir,
      acpSessionId,
      'implementation_plan.md.metadata.json',
      JSON.stringify({ title: 'Implementation Plan', artifactType: 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN' }),
      1_700_000_004_000,
    );
    writeBrainFile(
      appDataDir,
      acpSessionId,
      'scratch/notes.txt',
      'scratch body',
      1_700_000_002_000,
    );
    writeBrainFile(
      appDataDir,
      acpSessionId,
      '.system_generated/logs/transcript.jsonl',
      '{"step_index":0}\n',
      1_700_000_005_000,
    );

    const firstList = await listAgyArtifacts(appDataDir, [{ sessionID, acpSessionId }]);
    expect(firstList.map((a) => ({
      provider: a.provider,
      sessionID: a.sessionID,
      title: a.title,
      entry: a.entry,
    }))).toEqual([
      {
        provider: 'agy-brain',
        sessionID,
        title: 'Implementation Plan',
        entry: 'implementation_plan.md',
      },
      {
        provider: 'agy-scratch',
        sessionID,
        title: 'scratch/notes.txt',
        entry: 'scratch/notes.txt',
      },
      {
        provider: 'agy-brain',
        sessionID,
        title: 'task.md',
        entry: 'task.md',
      },
    ]);

    for (const item of firstList) {
      expect(item.id).toMatch(/^art_[0-9a-f]{24}$/);
      expect(item.url).toBe(`/api/experimental/artifacts/${encodeURIComponent(item.id)}/view/${item.entry}`);
      expect(item.time.updated).toBeGreaterThan(0);
      expect(item.time.created).toBeGreaterThan(0);
    }

    const secondList = await listAgyArtifacts(appDataDir, [{ sessionID, acpSessionId }]);
    expect(secondList.map((a) => a.id)).toEqual(firstList.map((a) => a.id));
  });

  it('reads text content, omits binary from files map, serves raw view bytes with mime types, and rejects path traversal', async () => {
    const appDataDir = makeTempDir();
    const acpSessionId = '6961abad-30e0-4a1f-b31d-e64899504b81';
    const sessionID = 'ses_visible_2';
    const bindings = [{ sessionID, acpSessionId }];

    writeBrainFile(appDataDir, acpSessionId, 'docs/plan.md', '# Hello\n');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    writeBrainFile(appDataDir, acpSessionId, 'preview.png', pngBytes);

    const listed = await listAgyArtifacts(appDataDir, bindings);
    const mdInfo = listed.find((a) => a.entry === 'docs/plan.md')!;
    const pngInfo = listed.find((a) => a.entry === 'preview.png')!;

    const mdContent = await getAgyArtifactContent(appDataDir, bindings, mdInfo.id);
    expect(mdContent).toEqual({
      info: mdInfo,
      files: { 'docs/plan.md': '# Hello\n' },
    });

    const pngContent = await getAgyArtifactContent(appDataDir, bindings, pngInfo.id);
    expect(pngContent).toEqual({
      info: pngInfo,
      files: {},
    });

    expect(await getAgyArtifactContent(appDataDir, bindings, 'art_missing')).toBeUndefined();

    const mdView = await readAgyArtifactView(appDataDir, bindings, mdInfo.id, 'docs/plan.md');
    expect(mdView).toMatchObject({ status: 'ok', mime: 'text/markdown; charset=utf-8' });
    if (mdView.status === 'ok') {
      expect(Buffer.from(mdView.bytes).toString('utf8')).toBe('# Hello\n');
    }

    const pngView = await readAgyArtifactView(appDataDir, bindings, pngInfo.id, 'preview.png');
    expect(pngView).toMatchObject({ status: 'ok', mime: 'image/png' });
    if (pngView.status === 'ok') {
      expect(Buffer.from(pngView.bytes)).toEqual(pngBytes);
    }

    // Path traversal / escape attempts must be explicitly rejected as invalid, not 404.
    expect(await readAgyArtifactView(appDataDir, bindings, mdInfo.id, '../secret.txt')).toEqual({
      status: 'forbidden',
    });
    expect(await readAgyArtifactView(appDataDir, bindings, mdInfo.id, '..%2Fsecret.txt')).toEqual({
      status: 'forbidden',
    });
    expect(await readAgyArtifactView(appDataDir, bindings, mdInfo.id, '/etc/passwd')).toEqual({
      status: 'forbidden',
    });
    expect(await readAgyArtifactView(appDataDir, bindings, mdInfo.id, 'docs/other.md')).toEqual({
      status: 'not_found',
    });
  });

  it('identifies agy commands and resolves brain artifact paths while ignoring .system_generated and metadata sidecars', () => {
    expect(isAgyAgentCommand('agy')).toBe(true);
    expect(isAgyAgentCommand('/usr/local/bin/agy')).toBe(true);
    expect(isAgyAgentCommand('node', 'C:\\bin\\agy.exe')).toBe(true);
    expect(isAgyAgentCommand('antigravity-cli')).toBe(true);
    expect(isAgyAgentCommand('opencode')).toBe(false);
    expect(isAgyAgentCommand('node', 'tests/fake-acp-agent.mjs')).toBe(false);

    const appDataDir = makeTempDir();
    const uuid = '6961abad-30e0-4a1f-b31d-e64899504b81';
    expect(
      resolveBrainArtifactRelPath(appDataDir, uuid, join(appDataDir, 'brain', uuid, 'plan.md')),
    ).toBe('plan.md');
    expect(
      resolveBrainArtifactRelPath(appDataDir, uuid, join(appDataDir, 'brain', uuid, 'scratch', 'a.txt')),
    ).toBe('scratch/a.txt');
    expect(
      resolveBrainArtifactRelPath(
        appDataDir,
        uuid,
        join(appDataDir, 'brain', uuid, '.system_generated', 'logs', 'transcript.jsonl'),
      ),
    ).toBeUndefined();
    expect(
      resolveBrainArtifactRelPath(appDataDir, uuid, join(appDataDir, 'brain', uuid, 'plan.md.metadata.json')),
    ).toBeUndefined();
    expect(
      resolveBrainArtifactRelPath(appDataDir, uuid, join(appDataDir, 'brain', 'other-uuid', 'plan.md')),
    ).toBeUndefined();
    expect(
      resolveBrainArtifactRelPath(appDataDir, uuid, '/tmp/outside.md'),
    ).toBeUndefined();
  });
});

describe('BridgeServer /api/experimental/artifacts endpoints', () => {
  it('returns empty providers and artifacts for non-agy bridges', async () => {
    const { url } = await startBridge();

    const providersRes = await fetch(`${url}/api/experimental/artifacts/providers`);
    expect(providersRes.status).toBe(200);
    expect(await providersRes.json()).toMatchObject({
      location: { directory: expect.any(String) },
      data: [],
    });

    const listRes = await fetch(`${url}/api/experimental/artifacts`);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({
      location: { directory: expect.any(String) },
      data: [],
    });

    const getRes = await fetch(`${url}/api/experimental/artifacts/art_missing`);
    expect(getRes.status).toBe(404);
  });

  it('serves agy providers, filtered lists, content, raw views with Content-Type, and 403 traversal guard', async () => {
    const appDataDir = makeTempDir();
    const { url } = await startBridge({ agyArtifactsDir: appDataDir });

    const providersRes = await fetch(`${url}/api/experimental/artifacts/providers`);
    expect(providersRes.status).toBe(200);
    expect(await providersRes.json()).toMatchObject({
      data: AGY_ARTIFACT_PROVIDERS,
    });

    const createRes = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const sessionID = ((await createRes.json()) as { data: { id: string } }).data.id;

    // Unbound session cleanly returns [].
    const unboundList = await fetch(`${url}/api/experimental/artifacts?sessionID=${encodeURIComponent(sessionID)}`);
    expect(unboundList.status).toBe(200);
    expect(((await unboundList.json()) as { data: unknown[] }).data).toEqual([]);

    // Trigger prompt to bind fake-session-1.
    const promptRes = await fetch(`${url}/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }),
    });
    expect(promptRes.status).toBe(200);

    const acpSessionId = 'fake-session-1';
    writeBrainFile(appDataDir, acpSessionId, 'plan.md', '# Plan\n', 1_700_000_002_000);
    writeBrainFile(appDataDir, acpSessionId, 'scratch/note.txt', 'note', 1_700_000_001_000);
    writeBrainFile(appDataDir, acpSessionId, '.system_generated/logs/transcript.jsonl', '{}', 1_700_000_009_000);

    const listAll = (await (await fetch(`${url}/api/experimental/artifacts`)).json()) as {
      data: Array<{ id: string; provider: string; entry: string; url: string; sessionID?: string }>;
    };
    expect(listAll.data.map((a) => ({ provider: a.provider, entry: a.entry, sessionID: a.sessionID }))).toEqual([
      { provider: 'agy-brain', entry: 'plan.md', sessionID },
      { provider: 'agy-scratch', entry: 'scratch/note.txt', sessionID },
    ]);

    const listScratch = (await (
      await fetch(`${url}/api/experimental/artifacts?sessionID=${encodeURIComponent(sessionID)}&provider=agy-scratch`)
    ).json()) as { data: Array<{ entry: string }> };
    expect(listScratch.data.map((a) => a.entry)).toEqual(['scratch/note.txt']);

    const planId = listAll.data[0]!.id;
    const getPlan = await fetch(`${url}/api/experimental/artifacts/${encodeURIComponent(planId)}`);
    expect(getPlan.status).toBe(200);
    expect(await getPlan.json()).toMatchObject({
      data: {
        info: { id: planId, entry: 'plan.md' },
        files: { 'plan.md': '# Plan\n' },
      },
    });

    const missingGet = await fetch(`${url}/api/experimental/artifacts/art_nonexistent`);
    expect(missingGet.status).toBe(404);

    const viewPlan = await fetch(`${url}${listAll.data[0]!.url}`);
    expect(viewPlan.status).toBe(200);
    expect(viewPlan.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await viewPlan.text()).toBe('# Plan\n');

    const redirectView = await fetch(`${url}/api/experimental/artifacts/${encodeURIComponent(planId)}/view`, {
      redirect: 'manual',
    });
    expect(redirectView.status).toBe(308);
    expect(redirectView.headers.get('location')).toBe(`/api/experimental/artifacts/${encodeURIComponent(planId)}/view/`);

    const encodedTraversal = await fetch(`${url}/api/experimental/artifacts/${encodeURIComponent(planId)}/view/%2e%2e%2Fsecret`);
    expect(encodedTraversal.status).toBe(403);

    const rawTraversal = await rawHttpGet(
      url,
      `/api/experimental/artifacts/${encodeURIComponent(planId)}/view/../../secret`,
    );
    expect(rawTraversal.status).toBe(403);
  });

  it('emits artifact.updated and tui.toast.show when write_file or edit_file targets brain/<acpSessionId>/ (and ignores .system_generated/)', async () => {
    const appDataDir = makeTempDir();
    const { url } = await startBridge({
      agyArtifactsDir: appDataDir,
      env: {
        FAKE_ACP_ARTIFACT_DIR: appDataDir,
        FAKE_ACP_ARTIFACT_WRITE: 'walkthrough.md',
        FAKE_ACP_ARTIFACT_EDIT: 'scratch/draft.md',
        FAKE_ACP_ARTIFACT_LOCATIONS_ONLY: 'notes/from-locations.md',
        FAKE_ACP_ARTIFACT_SYSTEM_WRITE: '1',
      },
    });
    const sse = openSse(url);
    await sse.ready;

    try {
      const createRes = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const sessionID = ((await createRes.json()) as { data: { id: string } }).data.id;

      const promptRes = await fetch(`${url}/api/session/${encodeURIComponent(sessionID)}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'write artifacts' }] }),
      });
      expect(promptRes.status).toBe(200);

      await sse.until(
        (events) =>
          events.filter((e) => e.type === 'artifact.updated').length >= 3 &&
          events.filter((e) => e.type === 'tui.toast.show').length >= 3,
      );

      const artifactEvents = sse.events.filter((e) => e.type === 'artifact.updated');
      const toastEvents = sse.events.filter((e) => e.type === 'tui.toast.show');
      expect(artifactEvents).toHaveLength(3);
      expect(toastEvents).toHaveLength(3);
      expect(toastEvents.map((e) => e.data)).toEqual([
        { message: 'Artifact updated: walkthrough.md — /artifact to review', variant: 'info' },
        { message: 'Artifact updated: scratch/draft.md — /artifact to review', variant: 'info' },
        { message: 'Artifact updated: notes/from-locations.md — /artifact to review', variant: 'info' },
      ]);
    } finally {
      sse.close();
    }
  });

  it('auto-enables artifacts for typedCommand="agy" using --app-data-dir without agyArtifactsDir override', async () => {
    const appDataDir = makeTempDir();
    const { url } = await startBridge({
      typedCommand: 'agy',
      extraArgs: ['acp', '--app-data-dir', appDataDir],
    });

    const providersRes = await fetch(`${url}/api/experimental/artifacts/providers`);
    expect(providersRes.status).toBe(200);
    expect(await providersRes.json()).toMatchObject({ data: AGY_ARTIFACT_PROVIDERS });

    const createRes = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const sessionID = ((await createRes.json()) as { data: { id: string } }).data.id;
    await fetch(`${url}/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }),
    });

    writeBrainFile(appDataDir, 'fake-session-1', 'report.md', '# Report\n');
    const listRes = await fetch(`${url}/api/experimental/artifacts?sessionID=${encodeURIComponent(sessionID)}`);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({
      data: [{ entry: 'report.md', provider: 'agy-brain', sessionID }],
    });
  });
});
