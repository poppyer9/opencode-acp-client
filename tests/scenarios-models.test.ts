/**
 * Scenario-engine assertions: model catalog, slow start, variant durability, bare-ID resolution, dual-catalog deduplication, and model switches.
 *
 * These drive the **real** stack — the bridge spawns the fake agent over stdio,
 * the assertions read the HTTP surface the TUI reads — so a green run here means
 * the client behaved, not that the agent echoed what it was told.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { BridgeServer } from '../src/server.js';
import {
  createScenarioHarness,
  FAKE_AGENT,
  collectSse,
  createSession,
  messages,
  runTurn,
  sseDuring,
} from './helpers/scenario-harness.js';

const {
  servers,
  logs,
  deferredRemovals,
  start,
  startLaunched,
  cleanup,
  cleanupScripts,
} = createScenarioHarness();

afterAll(cleanupScripts);
afterEach(cleanup);

describe('an agent that is slow to start', () => {
  it('still gets its models into the catalog, rather than leaving the placeholder', async () => {
    // A slow `session/new` is the case where waitForCatalog's deadline can bite:
    // fall back and /api/model answers with the placeholder provider `acp`, which a
    // length check would happily accept.
    const url = await start('rich-turn', { FAKE_ACP_DELAY_SESSION_NEW_MS: '2500' });
    const session = await createSession(url);
    await runTurn(url, session);

    const body = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ providerID?: string; id?: string }> | Record<string, unknown>;
    };
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/acp\/default/);
    expect(text).toMatch(/fake/);
  });
});

describe('the model a restored session already had', () => {
  it('takes it from the resume response instead of the catalog default', async () => {
    // Measured on a real agent: a restored session's first turn was sent with the
    // catalog default (a different model than the conversation used) and failed
    // with "turn failed: Connection error", while the session's own model worked.
    // `session/resume`'s response carries the session's config options, exactly like
    // `session/new`, so that is the truth to adopt.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: {
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_CAPS_RESUME: '1',
        // session/new calls this model-1; the resumed session says model-2.
        FAKE_ACP_RESUME_MODEL: '["fake","model-2"]',
      },
      resumeSession: 'resume-own-model',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const stream = collectSse(`${url}/api/event`, 6000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await runTurn(url, 'resume-own-model', 'go');
    await new Promise((resolve) => setTimeout(resolve, 400));
    stream.stop();

    const started = stream.frames
      .map((frame) => JSON.parse(frame) as { type: string; data?: Record<string, unknown> })
      .find((event) => event.type === 'session.step.started');
    const model = started?.data?.model as { id?: string; providerID?: string } | undefined;
    expect(model).toEqual({ id: 'model-2', providerID: 'fake' });
  });
});

describe('the standard ACP model list', () => {
  it('reads models.availableModels, which the opencode shape does not use', async () => {
    // Only the standard field here — no opencode-shaped config option — which is what
    // qwen (and per the ecosystem survey gemini and kimi) actually send. Before this,
    // /api/model stayed on the acp/default placeholder and the picker was empty.
    const url = await start('rich-turn', { FAKE_ACP_MODELS: '0', FAKE_ACP_MODELS_FIELD: '1' });
    const session = await createSession(url);
    await runTurn(url, session);

    const catalog = JSON.stringify(await (await fetch(`${url}/api/model`)).json());
    expect(catalog).toContain('qwen-like-1');
    expect(catalog).toContain('qwen-like-2');
    expect(catalog).not.toContain('acp/default');

    // Agents with models.availableModels only (no configOptions[model]) switch via session/set_model.
    const switched = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'qwen-like-2', id: 'qwen-like-2' } }),
    });
    expect(switched.status).toBe(204);
    expect(logs.some((line) => line.includes('[fake] set_model=qwen-like-2'))).toBe(true);
  });
});

describe('an agent whose two model surfaces disagree on spelling', () => {
  // ★ Measured with codex-acp 2.8.0: `configOptions` names `deepseek-flash` while
  // `models.availableModels` names `deepseek-flash[high]`, and `session/set_model`
  // rejects the bare spelling while `session/set_config_option` accepts it. When
  // `configOptions[model]` is present, we keep it authoritative: re-posting `suffixed-1`
  // short-circuits, and switching to `suffixed-2` uses stable `session/set_config_option`
  // rather than `session/set_model`.
  it('short-circuits current bare model and switches via session/set_config_option instead of set_model', async () => {
    const url = await start('rich-turn', {
      FAKE_ACP_MODELS_SUFFIXED: '1',
      FAKE_ACP_MODELS: '',
      FAKE_ACP_MODELS_FIELD: '',
    });
    const session = await createSession(url);
    await runTurn(url, session);
    const catalog = await (await fetch(`${url}/api/model`)).json();
    const models = (catalog.data ?? []) as Array<{ id?: string; providerID?: string }>;
    const bare = models.find((model) => model.id === 'suffixed-1');
    expect(models.map((m) => m.id), 'the bare id must reach the picker').toContain('suffixed-1');
    const noop = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: bare?.providerID ?? 'acp', id: 'suffixed-1' } }),
    });
    expect(noop.status).toBe(204);
    expect(logs.join('\n')).toMatch(/already selected; not calling the agent/);

    const switched = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: bare?.providerID ?? 'acp', id: 'suffixed-2' } }),
    });
    expect(switched.status).toBe(204);
    expect(logs.some((line) => line.includes('[fake] set_config_option model=suffixed-2'))).toBe(true);
    expect(logs.some((line) => line.includes('[fake] set_model='))).toBe(false);
  });
});

describe('both model sources at once', () => {
  it('lets configOptions[model] own the catalog when both surfaces are present', async () => {
    const url = await start('rich-turn', { FAKE_ACP_MODELS: '1', FAKE_ACP_MODELS_FIELD: '1' });
    const session = await createSession(url);
    await runTurn(url, session);
    const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ providerID?: string; id?: string }>;
    };
    // Trade-off: when `configOptions` already defines a `model` option, we keep it
    // authoritative and ignore `models.availableModels` instead of merging disjoint entries,
    // preventing dual-surface agents (codex-acp, agy acp) from injecting fake `[id, id]`
    // providers for flattened `model-effort` combinations.
    expect(catalog.data.map((m) => `${m.providerID}/${m.id}`)).toEqual(['fake/model-1', 'fake/model-2']);
  });
});

describe('the model switch the client announces', () => {
  it('names the model, because the client renders "switched to <name>"', async () => {
    // The agent moves the session to a model that is in its own advertised catalog,
    // which is the case where the UI has a name to print.
    const url = await start('rich-turn', { FAKE_ACP_MODEL_UPDATE: '["fake","model-1"]' });
    const session = await createSession(url);

    const stream = collectSse(`${url}/api/event`, 6000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    // The switch is announced from the agent's own `config_option_update`, which the
    // fake agent sends while a turn runs — that is the path the UI sees, not our POST.
    await runTurn(url, session);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    stream.stop();

    const selected = stream.frames
      .map((frame) => JSON.parse(frame) as { type: string; data?: { model?: { name?: unknown; modelID?: unknown } } })
      .find((event) => event.type === 'session.model.selected');
    expect(selected).toBeDefined();
    // `name` is what the line prints; without it the UI says "已切换到 undefined".
    expect(typeof selected!.data?.model?.name).toBe('string');
    expect(selected!.data?.model?.name).toBeTruthy();
  });
});

describe('a model switch to the model already selected', () => {
  it('answers 204 without calling the agent', async () => {
    // Measured on a real agent (both backend profiles): `session/set_config_option`
    // on a session that has already run — or was resumed — makes every later turn
    // fail with the agent's own "turn failed: Connection error", while the same model
    // chosen before the first turn works. The TUI re-posts its selection on mount, so
    // the no-op case is the common one; skipping it keeps the session usable and
    // saves a pointless agent call.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ location: { directory: process.cwd() } }),
      })
    ).json()) as { data: { id: string } };
    const session = created.data.id;
    // Start the agent so its own config options exist (model-1 is the fixture's).
    await fetch(`${url}/api/session/${session}/message`).catch(() => undefined);

    const response = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1' } }),
    });
    expect(response.status).toBe(204);
    expect(logs.join('\n')).toMatch(/already selected; not calling the agent/);
    // Our own "forwarded to the agent" line, not the agent's config_option_update
    // (which is logged as "agent switched the model -> …").
    expect(logs.join('\n')).not.toMatch(/\[bridge\] model -> fake\/model-1/);

    // A real switch still goes to the agent.
    const switched = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-2' } }),
    });
    expect(switched.status).toBe(204);
    expect(logs.join('\n')).toMatch(/\[bridge\] model -> fake\/model-2/);
  });
});

describe('the model value sent to the agent', () => {
  it('is the value the agent advertised, not a format we assumed', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    await runTurn(url, session); // the agent advertises its options on the first turn
    const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ providerID?: string; modelID?: string; name?: string }>;
    };
    // A DIFFERENT model than the session's current one: switching to the one already
    // selected is a no-op the bridge answers without calling the agent.
    const target =
      catalog.data.find((entry) => entry.modelID === 'model-2') ??
      catalog.data.find((entry) => entry.providerID && entry.modelID);
    expect(target).toBeDefined();

    await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: target!.providerID, modelID: target!.modelID } }),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The agent must have accepted it. Writing the wrong format is an error from the
    // agent ("model value must be a provider/model string"), which the desktop surfaces
    // as "request failed / unknown error" and which leaves the session on the old model.
    expect(logs.filter((line) => line.includes('/model failed'))).toEqual([]);
    expect(logs.some((line) => line.includes(`model -> ${target!.providerID}/${target!.modelID}`))).toBe(true);
  });
});

describe('a model switch the agent refuses', () => {
  it('answers the declared 400 and leaves the session on the old model', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_SET_CONFIG_FAILS: '1' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const created = (await (await fetch(`${url}/api/session`, { method: 'POST', body: '{}' })).json()) as {
      data: { id: string };
    };
    const switched = await fetch(`${url}/api/session/${created.data.id}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-2' } }),
    });
    expect(switched.status).toBe(400);
    const body = (await switched.json()) as { _tag?: string; message?: string };
    expect(body._tag).toBe('InvalidRequestError');
    expect(body.message).toContain('refused the model switch');
    expect(logs.join('\n')).toMatch(/\/model failed: Invalid params: model switch refused/);
  });
});

describe('a new tab after a restored tab from another agent', () => {
  it("serves the launch agent's models, and ignores the restored tab's stale pick", async () => {
    // Reported: launch with dsh in a directory that had an opencode tab. The TUI restored
    // the opencode tab, the new tab's composer showed opencode's models, and sending a
    // prompt failed with "Failed to set up session" / "Failed to switch model". The model
    // catalog must belong to the tab in front (here: the newly created one), and a stale
    // re-post of the other agent's model must not be forwarded to the new agent.
    const dir = mkdtempSync(join(tmpdir(), 'oac-mixed-'));
    const mapPath = join(dir, 'sessions.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_old: {
          acpSessionId: 'agent-old',
          directory: dir,
          agent: { command: process.execPath, args: [FAKE_AGENT, '--model-only=model-1'] },
          updatedAt: 1,
        },
      }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT, '--model-only=model-2'],
        directory: dir,
        port: 0,
        env: { FAKE_ACP_MODELS: '1' },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;
      const catalog = async (): Promise<string[]> =>
        ((await (await fetch(`${base}/api/model`)).json()) as { data: Array<{ modelID?: string }> }).data.map(
          (m) => m.modelID ?? '',
        );

      // The TUI's per-agent state means it should not ask for the other agent's tab at
      // all; if anything still does (a stale tab, a -s, a hand-written map), the bridge
      // refuses instead of spawning the other agent.
      const refused = await fetch(`${base}/api/session/ses_old`);
      expect(refused.status).toBe(404);

      // Then it creates the new tab. Its catalog must be the launch agent's.
      const created = (await (
        await fetch(`${base}/api/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'ses_new' }),
        })
      ).json()) as { data: { id: string } };
      expect(created.data.id).toBe('ses_new');
      expect(await catalog()).toEqual(['model-2']);

      // A model this client's agent never offered is refused (400). With one client =
      // one agent the other agent's catalog is not live, so the old 204 "belongs to
      // another live agent" path cannot be reached here; the refusal is the honest one.
      const reply = await fetch(`${base}/api/session/ses_new/model`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: { providerID: 'fake', modelID: 'model-1' } }),
      });
      expect(reply.status).toBe(400);
      expect(await catalog()).toEqual(['model-2']);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('the model an assistant card names', () => {
  it('is a real catalog entry, never the acp/default placeholder', async () => {
    const url = await start('rich-turn', {
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_REPLY: 'model probe reply',
    });
    const session = await createSession(url);
    await runTurn(url, session);
    // Read the catalog after the turn: before the agent has answered, `/api/model` is
    // deliberately the `acp/default` placeholder, which is the very confusion under test.
    const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; modelID?: string; providerID?: string }>;
    };
    const advertised = catalog.data.filter((model) => model.providerID !== 'acp');
    expect(advertised.length).toBeGreaterThan(0);

    const catalogKeys = new Set(
      advertised.map((model) => `${model.providerID}/${model.modelID ?? model.id}`),
    );
    const items = await messages(url, session);
    const assistant = items.find((item) => item.type === 'assistant') as
      | { model?: { providerID?: string; id?: string } }
      | undefined;
    expect(assistant?.model).toBeDefined();
    const { providerID, id } = assistant!.model!;
    // The card footer resolves the message's model against the catalog and prints
    // `${providerID}/${id}` when it cannot find it — which is how a stored `acp/default`
    // placeholder surfaced on screen as "acp/unknown". Assert it resolves.
    expect(providerID).not.toBe('acp');
    expect(id).not.toBe('unknown');
    expect(catalogKeys.has(`${providerID}/${id}`)).toBe(true);
  });
});

describe('restored from main while resolving the Windows merge', () => {
  it('announces the model catalog after a resume, not just the current model', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
      resumeSession: 'resume-me',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    // Subscribed BEFORE anything else, exactly as a client is: the startup fetch of the catalog
    // is what leaves it with the placeholder.
    const frames: string[] = [];
    const request = (await import('node:http')).request(`${url}/api/event`, (response) => {
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => frames.push(chunk));
    });
    request.end();
    await new Promise((resolve) => setTimeout(resolve, 250));

    await fetch(`${url}/api/session`).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 800));

    const seen = frames.join('');
    expect(seen).toContain('"type":"model.updated"');
    // And the catalog it points at is real once the client looks again.
    const models = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ providerID?: string }>;
    };
    expect(models.data.some((model) => model.providerID !== 'acp')).toBe(true);
  })

  it('does not adopt a titled agent session the map has never paired', async () => {
    // The list is still REQUESTED — a resumed session needs it to find its agent id — but
    // nothing is adopted. See the `--continue` block above for why.
    const url = await start('rich-turn', {
      FAKE_ACP_CAPS_LIST_SESSIONS: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const listed = (await (await fetch(`${url}/api/session`)).json()) as {
      data: Array<{ id: string; title?: string; acpSessionId?: string }>;
    };
    // The title is the fixture's own: `session/list` offered it with that name, and the
    // bridge used to adopt it under a `ses_acp_…` alias.
    expect(listed.data.find((session) => session.title === 'Imported old conversation')).toBeUndefined();
  })

  it('leaves a session the map has never paired out of the list the TUI reads', async () => {
    // ★ This used to assert the opposite, and that was the bug.
    //
    // `GET /api/session` — which the TUI issues at startup — ran session discovery and gave
    // every titled session an alias, so `-c` would find the agent's conversations. With an
    // agent that keeps private ones, it adopted those too: measured against
    // a third-party dsh ACP profile, 21 of 22 listed sessions were the agent's own, titled
    // "You are a careful implementer.". They became tabs, `-c` restored them, and cleaning
    // the map did not hold — the next launch wrote them back.
    //
    // `-c` now works off the map alone: the id it needs was recorded when that conversation
    // was actually used.
    const url = await start('rich-turn', {
      FAKE_ACP_CAPS_LIST_SESSIONS: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
      FAKE_ACP_REPLAY_ON_LOAD: '1',
    });
    const listed = (await (await fetch(`${url}/api/session`)).json()) as {
      data: Array<{ id: string; title?: string }>;
    };
    expect(listed.data.some((row) => row.id === 'ses_acp_listedagentsession1')).toBe(false);
    expect(listed.data.some((row) => row.title === 'Imported old conversation')).toBe(false);
  })

  it('does not leak an earlier map entry into a restored OPENCODE_ACP_CLIENT_SESSION_MAP when eager session/new flushes late', async () => {
    const dirA = mkdtempSync(join(tmpdir(), 'oac-map-leak-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'oac-map-leak-b-'));
    const mapA = join(dirA, 'sessions.json');
    const mapB = join(dirB, 'sessions.json');
    writeFileSync(
      mapA,
      JSON.stringify({
        ses_old_listed: {
          acpSessionId: 'listed-agent-session-1',
          directory: process.cwd(),
          title: 'Imported old conversation',
          createdAt: Date.parse('2026-01-09T08:00:00Z'),
          updatedAt: Date.parse('2026-01-10T08:00:00Z'),
        },
      }),
      'utf8',
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapA;
    try {
      const url1 = await start('rich-turn', {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_DELAY_SESSION_NEW_MS: '300',
      });
      await fetch(`${url1}/api/session`);

      // Simulate `finally` restoring OPENCODE_ACP_CLIENT_SESSION_MAP while the first bridge's
      // fire-and-forget `ensureAgent` (session/new) is still in flight and about to flush.
      process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapB;
      await servers[servers.length - 1]!.waitForCatalog(5_000);

      const url2 = await start('rich-turn', {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      });
      const listed = (await (await fetch(`${url2}/api/session`)).json()) as {
        data: Array<{ id: string; title?: string }>;
      };
      expect(listed.data.find((session) => session.title === 'Imported old conversation')).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dirA, dirB);
    }
  });

  it('switches the effort option even when the model is unchanged', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_EFFORT: '1' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ location: { directory: process.cwd() } }),
      })
    ).json()) as { data: { id: string } };
    const session = created.data.id;
    await fetch(`${url}/api/session/${session}/message`).catch(() => undefined);

    const response = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'max' } }),
    });
    expect(response.status).toBe(204);
    const all = logs.join('\n');
    // The agent itself confirmed it — not just "we sent something".
    expect(all).toMatch(/\[fake\] set effort=max/);
    expect(all).toMatch(/\[bridge\] effort -> max/);

    // A repeat of the same pick is a no-op at the agent.
    logs.length = 0;
    await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'max' } }),
    });
    expect(logs.join('\n')).not.toMatch(/\[fake\] set effort=/);
  })
});

describe('startup /api/model race and fallback catalog', () => {
  it('waits for the pooled agent initialize before the first prompt', async () => {
    const url = await start('rich-turn', { FAKE_ACP_DELAY_INIT_MS: '350' });
    const session = await createSession(url);
    // A palette/model warm-up can attach a pooled client while initialize is still in flight.
    // The first prompt must wait for initialize instead of sending session/prompt into a
    // connection the SDK rejects with "ACP connection must be initialized".
    const turn = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'msg_init_race', text: 'hello after init', files: [], agents: [], delivery: 'steer' }),
    });
    expect(turn.status).toBe(200);
    const deadline = Date.now() + 5000;
    let settled = false;
    while (Date.now() < deadline) {
      const body = (await (await fetch(`${url}/api/session/${session}/message?order=desc`)).json()) as {
        data: Array<{ type?: string; content?: unknown[] }>;
      };
      if (body.data.some((message) => message.type === 'assistant')) {
        settled = true;
        break;
      }
      await new Promise((done) => setTimeout(done, 50));
    }
    expect(settled).toBe(true);
  });

  it('awaits an in-flight ensureAgent(focused) when session/load is still running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-inflight-model-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const env = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_DELAY_SESSION_LOAD_MS: '300',
      };
      const first = await start('rich-turn', env);
      const warmup = await createSession(first);
      await runTurn(first, warmup);
      const session = await createSession(first);
      await runTurn(first, session);

      const second = await startLaunched('rich-turn', env);
      await fetch(`${second}/api/session/${session}`);
      // Kick off ensureAgent(focused); with the pooled connection warm from waitForCatalog(),
      // agents.set runs synchronously while session/load takes 300ms.
      const msgReq = fetch(`${second}/api/session/${session}/message`);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const modelRes = (await (await fetch(`${second}/api/model`)).json()) as {
        data: Array<{ providerID?: string; id?: string }>;
      };
      await msgReq;
      expect(modelRes.data.some((m) => m.providerID === 'fake' && m.id !== 'default')).toBe(true);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('falls back to the same agent warmed catalog when session/load omits models, and still switches models', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-load-nomodels-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const baseEnv = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      };
      const first = await start('rich-turn', baseEnv);
      const warmup = await createSession(first);
      await runTurn(first, warmup);
      const session = await createSession(first);
      await runTurn(first, session);

      const second = await startLaunched('rich-turn', {
        ...baseEnv,
        FAKE_ACP_LOAD_NO_MODELS: '1',
        FAKE_ACP_DELAY_SESSION_LOAD_MS: '300',
      });
      await fetch(`${second}/api/session/${session}`);
      const msgReq = fetch(`${second}/api/session/${session}/message`);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const duringLoad = (await (await fetch(`${second}/api/model`)).json()) as {
        data: Array<{ providerID?: string; id?: string }>;
      };
      await msgReq;
      const afterLoad = (await (await fetch(`${second}/api/model`)).json()) as {
        data: Array<{ providerID?: string; id?: string }>;
      };
      const switched = await fetch(`${second}/api/session/${session}/model`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: { providerID: 'fake', modelID: 'model-2' } }),
      });

      expect(duringLoad.data.some((m) => m.providerID === 'fake' && m.id !== 'default')).toBe(true);
      expect(afterLoad.data.some((m) => m.providerID === 'fake' && m.id !== 'default')).toBe(true);
      expect(switched.status).toBeLessThan(400);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('emits model.updated when session/load returns configOptions in its RPC response', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-load-resp-models-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const baseEnv = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      };
      const first = await start('rich-turn', baseEnv);
      const session = await createSession(first);
      await runTurn(first, session);

      const second = await start('rich-turn', {
        ...baseEnv,
        FAKE_ACP_LOAD_MODELS_IN_RESPONSE: '1',
      });
      await fetch(`${second}/api/session/${session}`);
      const sse = await sseDuring(second, () => fetch(`${second}/api/session/${session}/message`));
      expect(sse).toContain('model.updated');
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('adopts a valid non-empty modelID from standardModels (models.availableModels)', async () => {
    const url = await startLaunched('rich-turn', {
      FAKE_ACP_MODELS: '',
      FAKE_ACP_MODELS_FIELD: '1',
    });
    expect(logs.join('\n')).not.toMatch(/adopted model qwen-like-1\/(?:\n|$)/);
    const session = await createSession(url);
    await runTurn(url, session);

    const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; providerID?: string }>;
    };
    const items = await messages(url, session);
    const assistant = items.find((item) => item.type === 'assistant') as
      | { model?: { providerID?: string; id?: string } }
      | undefined;
    expect(assistant?.model).toEqual({ providerID: 'qwen-like-1', id: 'qwen-like-1' });
    expect(
      catalog.data.some(
        (m) => m.providerID === assistant?.model?.providerID && m.id === assistant?.model?.id,
      ),
    ).toBe(true);
  });

  it('treats a non-placeholder provider/default model as real without re-emitting session.model.selected every turn', async () => {
    const url = await startLaunched('rich-turn', {
      FAKE_ACP_MODELS: 'provider-default',
    });
    const session = await createSession(url);
    await runTurn(url, session, 'first');

    const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; providerID?: string }>;
    };
    expect(catalog.data.some((m) => m.providerID === 'custom' && m.id === 'default')).toBe(true);

    const beforeLogs = logs.length;
    const sse = await sseDuring(url, () => runTurn(url, session, 'second'));
    expect(sse).not.toContain('session.model.selected');
    expect(logs.slice(beforeLogs).join('\n')).not.toContain('adopted model custom/default');

    const items = await messages(url, session);
    const assistant = items.find((item) => item.type === 'assistant') as
      | { model?: { providerID?: string; id?: string } }
      | undefined;
    expect(assistant?.model).toEqual({ providerID: 'custom', id: 'default' });
  });

  it('still treats the acp/default placeholder as unreal and ignores selecting it', async () => {
    // Scoping isRealModel() to `<provider>/default` must not turn the synthetic acp/default
    // placeholder into a real model: selecting it before ACP has answered is ignored without
    // spawning the agent (the pre-ACP guard in POST /model). No FAKE_ACP_MODELS = placeholder.
    const url = await start('rich-turn', {});
    const session = await createSession(url);
    const response = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'acp', id: 'default' } }),
    });
    expect(response.status).toBe(204);
    expect(logs.join('\n')).toContain('ignoring the pre-ACP placeholder selection');
    expect(logs.join('\n')).not.toMatch(/\[bridge\] model -> acp\/default/);
  });

  it('GET /api/command does not eagerly session/load adopted sessions when commands are already known', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-cmd-noload-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const env = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_COMMANDS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      };
      const first = await start('rich-turn', env);
      const warmup = await createSession(first);
      await runTurn(first, warmup);
      const session = await createSession(first);
      await runTurn(first, session);

      const second = await startLaunched('rich-turn', env);
      const before = logs.length;
      await fetch(`${second}/api/session/${session}`);
      const res = await fetch(`${second}/api/command?location[directory]=${encodeURIComponent(process.cwd())}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: Array<{ name: string }> };
      const names = body.data.map((c) => c.name);
      expect(names).toContain('greet');
      expect(names).toContain('status');
      expect(logs.slice(before).join('\n')).not.toContain('asking the agent to load');
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('session model variant durability across create, switch, and restart', () => {
  it('preserves model.variant on POST /api/session, session.created, and GET /api/session/:id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-variant-create-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: { FAKE_ACP_MODELS: '1', FAKE_ACP_EFFORT: '1', OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath },
        onLog: () => undefined,
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const url = `http://${host}:${port}`;
      // Warm catalog on pre-created shell like the real TUI does at startup.
      await fetch(`${url}/api/model`);

      const stream = collectSse(`${url}/api/event`, 3000);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const createdRes = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'ses_client_minted_var1',
          location: { directory: dir },
          model: { providerID: 'fake', id: 'model-1', variant: 'max' },
        }),
      });
      expect(createdRes.status).toBe(200);
      const created = (await createdRes.json()) as {
        data: { id: string; model?: { id?: string; providerID?: string; variant?: string } };
      };
      expect(created.data.model).toEqual({ id: 'model-1', providerID: 'fake', variant: 'max' });

      const fetched = (await (await fetch(`${url}/api/session/${created.data.id}`)).json()) as {
        data: { model?: { id?: string; providerID?: string; variant?: string } };
      };
      expect(fetched.data.model).toEqual({ id: 'model-1', providerID: 'fake', variant: 'max' });

      await new Promise((resolve) => setTimeout(resolve, 150));
      stream.stop();
      const createdEvent = stream.frames
        .map((frame) => JSON.parse(frame) as { type: string; data?: { session?: { model?: unknown } } })
        .find((event) => event.type === 'session.created');
      if (createdEvent) {
        expect(createdEvent.data?.session?.model).toEqual({ id: 'model-1', providerID: 'fake', variant: 'max' });
      }
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('updates durable session.model.variant and emits session.model.selected on variant change', async () => {
    const logs: string[] = [];
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_EFFORT: '1' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ location: { directory: process.cwd() } }),
      })
    ).json()) as { data: { id: string } };
    const session = created.data.id;
    await fetch(`${url}/api/session/${session}/message`).catch(() => undefined);

    const stream = collectSse(`${url}/api/event`, 3000);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const res = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'max' } }),
    });
    expect(res.status).toBe(204);

    const got = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { model?: { id?: string; providerID?: string; variant?: string } };
    };
    expect(got.data.model).toEqual({ id: 'model-1', providerID: 'fake', variant: 'max' });

    await new Promise((resolve) => setTimeout(resolve, 150));
    stream.stop();
    const selected = stream.frames
      .map((frame) => JSON.parse(frame) as { type: string; data?: { sessionID?: string; model?: Record<string, unknown> } })
      .filter((event) => event.type === 'session.model.selected' && event.data?.sessionID === session)
      .pop();
    expect(selected?.data?.model?.['variant']).toBe('max');

    // Clearing back to Default (no variant) drops durable variant.
    const cleared = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1' } }),
    });
    expect(cleared.status).toBe(204);
    const afterClear = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { model?: { id?: string; providerID?: string; variant?: string } };
    };
    expect(afterClear.data.model).toEqual({ id: 'model-1', providerID: 'fake' });
  });

  it('restores sticky model.variant across bridge restarts via SessionMap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-variant-restart-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const env = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_EFFORT: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_REPLAY_ON_LOAD: '1',
      };
      const first = await start('rich-turn', env);
      const session = await createSession(first);
      await runTurn(first, session);
      const switched = await fetch(`${first}/api/session/${session}/model`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'max' } }),
      });
      expect(switched.status).toBe(204);

      const second = await startLaunched('rich-turn', env);
      const adopted = (await (await fetch(`${second}/api/session/${session}`)).json()) as {
        data: { model?: { id?: string; providerID?: string; variant?: string } };
      };
      expect(adopted.data.model?.variant).toBe('max');
      await fetch(`${second}/api/session/${session}/message`);
      const loaded = (await (await fetch(`${second}/api/session/${session}`)).json()) as {
        data: { model?: { id?: string; providerID?: string; variant?: string } };
      };
      expect(loaded.data.model).toEqual({ id: 'model-1', providerID: 'fake', variant: 'max' });
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('leaves durable model.variant untouched when POST /model variant switch fails, and ignores unoffered models on POST /api/session', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_EFFORT: '1' },
      onLog: () => undefined,
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await server.waitForCatalog(5_000);

    // Unoffered model on POST /api/session falls back to catalog default rather than storing bogus model.
    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          location: { directory: process.cwd() },
          model: { providerID: 'bogus', id: 'nonexistent', variant: 'max' },
        }),
      })
    ).json()) as { data: { id: string; model?: { id?: string; providerID?: string; variant?: string } } };
    expect(created.data.model).toEqual({ id: 'model-1', providerID: 'fake' });

    const okSwitch = await fetch(`${url}/api/session/${created.data.id}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'high' } }),
    });
    expect(okSwitch.status).toBe(204);

    // Agent refuses invalid effort 'bogus'; durable variant must stay 'high'.
    const refused = await fetch(`${url}/api/session/${created.data.id}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'bogus' } }),
    });
    expect(refused.status).toBe(400);
    const got = (await (await fetch(`${url}/api/session/${created.data.id}`)).json()) as {
      data: { model?: { id?: string; providerID?: string; variant?: string } };
    };
    expect(got.data.model).toEqual({ id: 'model-1', providerID: 'fake', variant: 'high' });
  });
});

describe('bare-ID model resolution and dual-catalog deduplication', () => {
  it('short-circuits bare-ID re-posts, keeps single-provider catalog clean, and switches via session/set_config_option', async () => {
    const url = await start('rich-turn', {
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODELS_HYPHEN: '1',
    });
    const session = await createSession(url);
    await runTurn(url, session);

    const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; providerID?: string }>;
    };
    expect(catalog.data.map((m) => `${m.providerID}/${m.id}`)).toEqual(['acp/bare-1', 'acp/bare-2']);
    expect(logs.some((line) => line.includes('[bridge] /api/model:') && line.includes('models=2 providers=0 (single provider)'))).toBe(true);

    const noop = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'acp', id: 'bare-1', variant: 'high' } }),
    });
    expect(noop.status).toBe(204);
    expect(logs.join('\n')).toMatch(/already selected; not calling the agent/);
    expect(logs.some((line) => line.includes('[fake] set_config_option model='))).toBe(false);
    expect(logs.some((line) => line.includes('[fake] set_model='))).toBe(false);

    const switched = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'acp', id: 'bare-2', variant: 'high' } }),
    });
    expect(switched.status).toBe(204);
    expect(logs.some((line) => line.includes('[fake] set_config_option model=bare-2'))).toBe(true);
    expect(logs.some((line) => line.includes('[fake] set_model='))).toBe(false);
  });

  it('resolves grouped bare-ID models via groupId/group and short-circuits re-posts', async () => {
    const url = await start('rich-turn', { FAKE_ACP_MODELS: 'grouped' });
    const session = await createSession(url);
    await runTurn(url, session);

    const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; providerID?: string }>;
    };
    expect(catalog.data.map((m) => `${m.providerID}/${m.id}`)).toEqual(['grp-a/bare-1', 'grp-b/bare-2']);

    const noopFirst = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'grp-a', id: 'bare-1' } }),
    });
    expect(noopFirst.status).toBe(204);
    expect(logs.some((line) => line.includes('[fake] set_config_option model='))).toBe(false);

    const switched = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'grp-b', id: 'bare-2' } }),
    });
    expect(switched.status).toBe(204);
    expect(logs.some((line) => line.includes('[fake] set_config_option model=bare-2'))).toBe(true);

    logs.length = 0;
    const noopSecond = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'grp-b', id: 'bare-2' } }),
    });
    expect(noopSecond.status).toBe(204);
    expect(logs.join('\n')).toMatch(/already selected; not calling the agent/);
    expect(logs.some((line) => line.includes('[fake] set_config_option model='))).toBe(false);
  });

  it('detects agent-initiated bare-ID model switches and keeps catalog counts stable across config_option_update', async () => {
    const url = await start('rich-turn', {
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODELS_HYPHEN: '1',
      FAKE_ACP_MODEL_UPDATE: 'bare-2',
    });
    const session = await createSession(url);
    const sse = collectSse(`${url}/api/event`, 6000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await runTurn(url, session);
    await new Promise((resolve) => setTimeout(resolve, 400));
    sse.stop();

    const selected = sse.frames
      .map((frame) => JSON.parse(frame) as { type: string; data?: { model?: { providerID?: string; modelID?: string; id?: string } } })
      .find((event) => event.type === 'session.model.selected' && (event.data?.model?.modelID ?? event.data?.model?.id) === 'bare-2');
    expect(selected?.data?.model?.providerID).toBe('acp');

    const after = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; providerID?: string }>;
    };
    expect(after.data.map((m) => `${m.providerID}/${m.id}`)).toEqual(['acp/bare-2', 'acp/bare-1']);
  });

  it('retains bare-ID model reported during session/load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-bare-load-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const baseEnv = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: 'bare',
        FAKE_ACP_MODELS_HYPHEN: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_REPLAY_ON_LOAD: '1',
      };
      const first = await start('rich-turn', baseEnv);
      const session = await createSession(first);
      await runTurn(first, session);

      const second = await startLaunched('rich-turn', {
        ...baseEnv,
        FAKE_ACP_LOAD_MODELS_IN_RESPONSE: '1',
        FAKE_ACP_LOAD_MODEL: 'bare-2',
      });
      await fetch(`${second}/api/session/${session}`);
      await fetch(`${second}/api/session/${session}/message`);
      const loaded = (await (await fetch(`${second}/api/session/${session}`)).json()) as {
        data: { model?: { id?: string; providerID?: string } };
      };
      expect(loaded.data.model).toEqual({ providerID: 'acp', id: 'bare-2' });
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('per-message model history across switches', () => {
  it('preserves Turn 1 model on /message, /message/:id, and /export after switching to model-2', async () => {
    const url = await start('rich-turn', { FAKE_ACP_MODELS: '1' });
    const session = await createSession(url);
    await runTurn(url, session, 'turn one');

    const switched = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-2' } }),
    });
    expect(switched.status).toBe(204);

    await runTurn(url, session, 'turn two');

    const listBody = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ id: string; type?: string; model?: { providerID?: string; id?: string } }>;
    };
    const assistants = listBody.data.filter((m) => m.type === 'assistant');
    expect(assistants).toHaveLength(2);
    // /message is newest-first: [turn 2, turn 1]
    expect(assistants[0]?.model).toEqual({ providerID: 'fake', id: 'model-2' });
    expect(assistants[1]?.model).toEqual({ providerID: 'fake', id: 'model-1' });

    const single = (await (await fetch(`${url}/api/session/${session}/message/${assistants[1]!.id}`)).json()) as {
      data: { model?: { providerID?: string; id?: string } };
    };
    expect(single.data.model).toEqual({ providerID: 'fake', id: 'model-1' });

    const exported = (await (await fetch(`${url}/api/experimental/session/${session}/export`)).json()) as {
      data: { messages: Array<{ type?: string; model?: { providerID?: string; id?: string } }> };
    };
    const exportedAssistants = exported.data.messages.filter((m) => m.type === 'assistant');
    expect(exportedAssistants.map((m) => m.model)).toEqual([
      { providerID: 'fake', id: 'model-1' },
      { providerID: 'fake', id: 'model-2' },
    ]);
  });

  it('does not freeze a refused deferred mid-turn model switch onto the next turn', async () => {
    const url = await start('slow', {
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_SET_CONFIG_FAILS: '1',
      FAKE_ACP_DELAY_MS: '500',
    });
    const session = await createSession(url);
    // Prime turn 1 on model-1 so reportedModelFor(record) is established.
    await runTurn(url, session, 'turn one');

    // Start turn 2, then queue a deferred mid-turn switch to model-2 that the agent will reject.
    const turn2 = runTurn(url, session, 'turn two');
    await new Promise((resolve) => setTimeout(resolve, 150));
    await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-2' } }),
    });
    await turn2;

    // Turn 3 reconciles the deferred switch, hits setConfig rejection, and must revert to model-1.
    await runTurn(url, session, 'turn three');

    const listBody = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ type?: string; model?: { providerID?: string; id?: string } }>;
    };
    const assistants = listBody.data.filter((m) => m.type === 'assistant');
    expect(assistants).toHaveLength(3);
    expect(assistants.map((m) => m.model)).toEqual([
      { providerID: 'fake', id: 'model-1' },
      { providerID: 'fake', id: 'model-1' },
      { providerID: 'fake', id: 'model-1' },
    ]);
    expect(logs.some((line) => line.includes('deferring fake/model-2'))).toBe(true);
    expect(logs.some((line) => line.includes("could not reconcile model 'fake/model-2'"))).toBe(true);
  });
});
