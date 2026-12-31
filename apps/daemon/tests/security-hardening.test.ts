import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  JsonRpcErrorCode,
  TINA_SYSTEM_BOT_ID,
  type Channel,
  type JsonRpcResponse,
} from '@tina/core';
import { loadDaemonConfig } from '../src/config.js';
import { TinaDaemon } from '../src/server.js';
import { readPreviewFile } from '../src/services/preview.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'tina-sec-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

async function callRpc<R = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params?: unknown,
): Promise<JsonRpcResponse<R>> {
  const res = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'sec-1', method, params }),
  });
  return (await res.json()) as JsonRpcResponse<R>;
}

describe('P0 #1 & P1 #9 Security hardening & bot validation', () => {
  it('enforces strict Origin checks (403 on cross-origin) and local auth token (401 without token, 200 with token) across HTTP, SSE, and WS', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();

    try {
      const base = daemon.httpTransport.baseUrl;
      const wsBase = daemon.httpTransport.wsUrl;

      // 1. /health returns minimal payload without leaking authToken
      const healthRes = await fetch(`${base}/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('access-control-allow-origin')).toBeNull();
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      expect(healthBody['ok']).toBe(true);
      expect(healthBody['authToken']).toBeUndefined();

      // 2. Cross-origin requests from third-party websites are rejected with 403 and no ACAO header
      for (const evilOrigin of [
        'https://evil.example',
        'http://attacker.local:8080',
        'http://127.0.0.1.evil.example',
      ]) {
        const preflight = await fetch(`${base}/rpc`, {
          method: 'OPTIONS',
          headers: { origin: evilOrigin },
        });
        expect(preflight.status).toBe(403);
        expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

        const rpcEvil = await fetch(`${base}/rpc`, {
          method: 'POST',
          headers: {
            origin: evilOrigin,
            'content-type': 'application/json',
            authorization: `Bearer ${daemon.authToken}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'daemon.ping' }),
        });
        expect(rpcEvil.status).toBe(403);
        expect(rpcEvil.headers.get('access-control-allow-origin')).toBeNull();
      }

      // 3. Missing or wrong token on /rpc and /events returns 401
      const noTokenRpc = await fetch(`${base}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'daemon.ping' }),
      });
      expect(noTokenRpc.status).toBe(401);

      const badTokenRpc = await fetch(`${base}/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer wrong-token-value',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: '1', method: 'daemon.ping' }),
      });
      expect(badTokenRpc.status).toBe(401);

      const noTokenSse = await fetch(`${base}/events`);
      expect(noTokenSse.status).toBe(401);

      // 4. Allowed loopback & Electron null/file origins with valid token succeed with 200
      const okLoopback = await fetch(`${base}/rpc`, {
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1:5173',
          'content-type': 'application/json',
          authorization: `Bearer ${daemon.authToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'ok-1', method: 'daemon.ping' }),
      });
      expect(okLoopback.status).toBe(200);
      expect(okLoopback.headers.get('access-control-allow-origin')).toBe(
        'http://127.0.0.1:5173',
      );

      const okNullOrigin = await fetch(`${base}/rpc`, {
        method: 'POST',
        headers: {
          origin: 'null',
          'content-type': 'application/json',
          authorization: `Bearer ${daemon.authToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'ok-2', method: 'daemon.ping' }),
      });
      expect(okNullOrigin.status).toBe(200);
      expect(okNullOrigin.headers.get('access-control-allow-origin')).toBe('null');

      // 5. SSE with ?token= query param succeeds
      const sseController = new AbortController();
      const okSse = await fetch(
        `${base}/events?token=${encodeURIComponent(daemon.authToken)}`,
        { signal: sseController.signal },
      );
      expect(okSse.status).toBe(200);
      sseController.abort();

      // 6. WebSocket rejects missing token (401) and untrusted origin (403), accepts valid token
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(wsBase);
          ws.once('open', () => {
            ws.close();
            resolve();
          });
          ws.once('unexpected-response', (_req, res) => {
            reject(new Error(`HTTP ${res.statusCode}`));
          });
          ws.once('error', reject);
        }),
      ).rejects.toThrow(/401/);

      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsBase}?token=${encodeURIComponent(daemon.authToken)}`, {
            headers: { origin: 'https://evil.example' },
          });
          ws.once('open', () => {
            ws.close();
            resolve();
          });
          ws.once('unexpected-response', (_req, res) => {
            reject(new Error(`HTTP ${res.statusCode}`));
          });
          ws.once('error', reject);
        }),
      ).rejects.toThrow(/403/);

      const okWs = new WebSocket(`${wsBase}?token=${encodeURIComponent(daemon.authToken)}`);
      await new Promise<void>((resolve, reject) => {
        okWs.once('open', () => resolve());
        okWs.once('error', reject);
      });
      okWs.close();
    } finally {
      await daemon.stop();
    }
  });

  it('enforces strict preview.readFile whitelist, blocks /etc/hosts, daemon internals, and symlink escape', async () => {
    const dir = await makeTempDir();
    const projectDir = await makeTempDir('tina-proj-');
    const outsideDir = await makeTempDir('tina-outside-');
    await fs.writeFile(path.join(projectDir, 'hello.txt'), 'safe content', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'outside secret', 'utf8');
    await fs.symlink(
      path.join(outsideDir, 'secret.txt'),
      path.join(projectDir, 'escape-link.txt'),
    );

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();

    try {
      const base = daemon.httpTransport.baseUrl;
      daemon.services.store.createProject({ name: 'Demo', rootPath: projectDir });

      // Allowed: file inside registered project
      const okRes = await callRpc<{ content: string }>(
        base,
        daemon.authToken,
        'preview.readFile',
        { path: path.join(projectDir, 'hello.txt') },
      );
      expect('result' in okRes).toBe(true);
      if ('result' in okRes) {
        expect(okRes.result.content).toBe('safe content');
      }

      // Allowed: file inside current daemon workspace / repo root (e.g. package.json)
      const workspaceFileRes = await callRpc<{ content: string; name: string }>(
        base,
        daemon.authToken,
        'preview.readFile',
        { path: path.join(process.cwd(), 'package.json') },
      );
      expect('result' in workspaceFileRes).toBe(true);
      if ('result' in workspaceFileRes) {
        expect(workspaceFileRes.result.name).toBe('package.json');
      }

      // Blocked: /etc/hosts without baseDir
      const etcRes = await callRpc(base, daemon.authToken, 'preview.readFile', {
        path: '/etc/hosts',
      });
      expect('error' in etcRes).toBe(true);
      if ('error' in etcRes) {
        expect(etcRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // Blocked: /etc/hosts even with caller-forged baseDir=/etc
      const etcBaseRes = await callRpc(base, daemon.authToken, 'preview.readFile', {
        path: 'hosts',
        baseDir: '/etc',
      });
      expect('error' in etcBaseRes).toBe(true);
      if ('error' in etcBaseRes) {
        expect(etcBaseRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // Blocked: daemon runtime info / DB files inside dataDir
      const daemonJsonRes = await callRpc(base, daemon.authToken, 'preview.readFile', {
        path: cfg.runtimeInfoPath,
      });
      expect('error' in daemonJsonRes).toBe(true);
      if ('error' in daemonJsonRes) {
        expect(daemonJsonRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // Blocked: arbitrary file outside registered projects
      const outsideRes = await callRpc(base, daemon.authToken, 'preview.readFile', {
        path: path.join(outsideDir, 'secret.txt'),
      });
      expect('error' in outsideRes).toBe(true);
      if ('error' in outsideRes) {
        expect(outsideRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // Blocked: symlink inside registered project pointing outside
      const symlinkRes = await callRpc(base, daemon.authToken, 'preview.readFile', {
        path: path.join(projectDir, 'escape-link.txt'),
        baseDir: projectDir,
      });
      expect('error' in symlinkRes).toBe(true);
      if ('error' in symlinkRes) {
        expect(symlinkRes.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
      }

      // Allowed: explicit session attachment when sessionId is passed
      const session = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        kind: 'bot_main',
        title: 'Attach Test',
      });
      await daemon.services.transcripts.append(session.id, {
        id: 'evt_att_1',
        sessionId: session.id,
        timestamp: new Date().toISOString(),
        type: 'turn_user',
        turnId: 'turn_1',
        content: 'Please read this file',
        attachments: [{ path: path.join(outsideDir, 'secret.txt') }],
      });
      const attachedRes = await callRpc<{ content: string }>(
        base,
        daemon.authToken,
        'preview.readFile',
        { path: path.join(outsideDir, 'secret.txt'), sessionId: session.id },
      );
      expect('result' in attachedRes).toBe(true);
      if ('result' in attachedRes) {
        expect(attachedRes.result.content).toBe('outside secret');
      }
    } finally {
      await daemon.stop();
    }
  });

  it('redacts channel secrets in channels.list/get/create/update and preserves stored secrets on partial update', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();

    try {
      const base = daemon.httpTransport.baseUrl;

      // Create webhook channel with secret
      const createdWebhook = await callRpc<{ channel: Channel }>(
        base,
        daemon.authToken,
        'channels.create',
        {
          name: 'Ops Hook',
          type: 'webhook',
          enabled: true,
          configJson: JSON.stringify({
            secret: 'my-super-secret-webhook-token',
            debounceEnabled: false,
          }),
        },
      );
      expect('result' in createdWebhook).toBe(true);
      const webhookCh = 'result' in createdWebhook ? createdWebhook.result.channel : null;
      expect(webhookCh).not.toBeNull();
      const createdCfg = JSON.parse(webhookCh!.configJson) as Record<string, unknown>;
      expect(createdCfg['secret']).toBeUndefined();
      expect(createdCfg['hasSecret']).toBe(true);

      // Create Feishu channel with appSecret
      const createdFeishu = await callRpc<{ channel: Channel }>(
        base,
        daemon.authToken,
        'channels.create',
        {
          name: 'Feishu Bot',
          type: 'feishu_ws',
          enabled: false,
          configJson: JSON.stringify({
            appId: 'cli_demo_123',
            appSecret: 'my-super-secret-feishu-key',
          }),
        },
      );
      expect('result' in createdFeishu).toBe(true);
      const feishuCh = 'result' in createdFeishu ? createdFeishu.result.channel : null;
      const feishuCfg = JSON.parse(feishuCh!.configJson) as Record<string, unknown>;
      expect(feishuCfg['appSecret']).toBeUndefined();
      expect(feishuCfg['hasAppSecret']).toBe(true);
      expect(feishuCfg['appId']).toBe('cli_demo_123');

      // channels.list & channels.get never expose plaintext secrets
      const listRes = await callRpc<{ channels: Channel[] }>(
        base,
        daemon.authToken,
        'channels.list',
      );
      expect('result' in listRes).toBe(true);
      if ('result' in listRes) {
        const serialized = JSON.stringify(listRes.result.channels);
        expect(serialized).not.toContain('my-super-secret-webhook-token');
        expect(serialized).not.toContain('my-super-secret-feishu-key');
      }

      const getRes = await callRpc<{ channel: Channel }>(
        base,
        daemon.authToken,
        'channels.get',
        { channelId: webhookCh!.id },
      );
      expect('result' in getRes).toBe(true);
      if ('result' in getRes) {
        const parsed = JSON.parse(getRes.result.channel.configJson) as Record<string, unknown>;
        expect(parsed['secret']).toBeUndefined();
        expect(parsed['hasSecret']).toBe(true);
      }

      // Updating webhook channel without passing secret preserves existing secret in DB
      await callRpc(base, daemon.authToken, 'channels.update', {
        channelId: webhookCh!.id,
        name: 'Ops Hook Renamed',
        configJson: JSON.stringify({ debounceEnabled: false }),
      });

      // Internal webhook ingress auth MUST still validate against the original secret
      const webhookUrl = `${base}/ingress/webhook/${webhookCh!.id}`;
      const unauth = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'test alert', bypassDebounce: true }),
      });
      expect(unauth.status).toBe(401);

      const authed = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer my-super-secret-webhook-token',
        },
        body: JSON.stringify({ text: 'Please investigate prod alert', bypassDebounce: true }),
      });
      expect(authed.status).toBe(200);
    } finally {
      await daemon.stop();
    }
  });

  it('protects bot_tina identity fields on bots.update and rejects blank names and traversal slugs on bots.create/update', async () => {
    const dir = await makeTempDir();
    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();

    try {
      const base = daemon.httpTransport.baseUrl;

      // 1. Tampering with bot_tina name, slug, or isSystem -> FORBIDDEN
      for (const badPayload of [
        { botId: TINA_SYSTEM_BOT_ID, name: 'Hacked Tina' },
        { botId: TINA_SYSTEM_BOT_ID, slug: 'evil-slug' },
        { botId: TINA_SYSTEM_BOT_ID, isSystem: false },
      ]) {
        const res = await callRpc(base, daemon.authToken, 'bots.update', badPayload);
        expect('error' in res).toBe(true);
        if ('error' in res) {
          expect(res.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
        }
      }

      // Allowed: updating bot_tina systemPrompt / defaultThinkingLevel still succeeds
      const okTinaUpdate = await callRpc<{ bot: { name: string; systemPrompt: string | null } }>(
        base,
        daemon.authToken,
        'bots.update',
        {
          botId: TINA_SYSTEM_BOT_ID,
          defaultThinkingLevel: 'high',
          systemPrompt: 'Be concise.',
        },
      );
      expect('result' in okTinaUpdate).toBe(true);
      if ('result' in okTinaUpdate) {
        expect(okTinaUpdate.result.bot.name).toBe('Tina');
        expect(okTinaUpdate.result.bot.systemPrompt).toBe('Be concise.');
      }

      // 2. Blank / whitespace bot name rejected
      for (const blankName of ['', '   ', '\t\n']) {
        const res = await callRpc(base, daemon.authToken, 'bots.create', {
          name: blankName,
        });
        expect('error' in res).toBe(true);
        if ('error' in res) {
          expect(res.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
        }
      }

      // 3. Traversal / illegal slug rejected
      for (const badSlug of [
        '../../etc/passwd',
        '../escape',
        'foo/bar',
        'foo\\bar',
        'has space',
        'UPPERCASE',
        '-starts-with-dash',
      ]) {
        const res = await callRpc(base, daemon.authToken, 'bots.create', {
          name: 'Valid Name',
          slug: badSlug,
        });
        expect('error' in res).toBe(true);
        if ('error' in res) {
          expect(res.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
        }
      }

      // 4. Valid bot created, then blank rename rejected
      const created = await callRpc<{ bot: { id: string; slug: string } }>(
        base,
        daemon.authToken,
        'bots.create',
        { name: 'Security Reviewer', slug: 'sec_reviewer-1' },
      );
      expect('result' in created).toBe(true);
      const botId = 'result' in created ? created.result.bot.id : '';

      const blankUpdate = await callRpc(base, daemon.authToken, 'bots.update', {
        botId,
        name: '   ',
      });
      expect('error' in blankUpdate).toBe(true);
      if ('error' in blankUpdate) {
        expect(blankUpdate.error.code).toBe(JsonRpcErrorCode.INVALID_PARAMS);
      }
    } finally {
      await daemon.stop();
    }
  });

  it('P1: allows macOS /tmp <-> /private/tmp symlink previews and cross-project/worktree absolute file:// paths while strictly blocking /etc/hosts, ~/.ssh, ~/.tina, and symlink escapes', async () => {
    const dir = await makeTempDir();
    const projectADir = await makeTempDir('tina-proj-a-');
    const projectBDir = await makeTempDir('tina-proj-b-');
    const worktreeDir = await makeTempDir('tina-wt-a-');
    const outsideDir = await makeTempDir('tina-outside-p1-');

    await fs.writeFile(path.join(projectADir, 'a.txt'), 'project A content', 'utf8');
    await fs.writeFile(path.join(projectBDir, 'deliverable.html'), '<h1>Project B</h1>', 'utf8');
    await fs.writeFile(path.join(worktreeDir, 'wt.ts'), 'export const wt = 1;\n', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'secret.txt'), 'top secret', 'utf8');
    await fs.symlink(
      path.join(outsideDir, 'secret.txt'),
      path.join(projectADir, 'escape-outside.txt'),
    );

    // 1. Symlinked baseDir vs realpath target (covers macOS /tmp <-> /private/tmp and generic symlink aliases)
    const symlinkAliasRoot = await makeTempDir('tina-alias-');
    const aliasToProjectA = path.join(symlinkAliasRoot, 'proj-a-link');
    await fs.symlink(projectADir, aliasToProjectA);
    const realProjectA = await fs.realpath(projectADir);

    const directAliasRes = await readPreviewFile({
      path: path.join(realProjectA, 'a.txt'),
      baseDir: aliasToProjectA,
    });
    expect(directAliasRes.content).toBe('project A content');

    const reverseAliasRes = await readPreviewFile({
      path: path.join(aliasToProjectA, 'a.txt'),
      baseDir: realProjectA,
    });
    expect(reverseAliasRes.content).toBe('project A content');

    if (process.platform === 'darwin') {
      const tmpDir = await fs.mkdtemp('/tmp/tina-macos-tmp-');
      tempDirs.push(tmpDir);
      const tmpFile = path.join(tmpDir, 'hello.html');
      await fs.writeFile(tmpFile, '<p>macOS tmp ok</p>', 'utf8');
      const privateTmpDir = tmpDir.replace(/^\/tmp\b/, '/private/tmp');
      const privateTmpFile = tmpFile.replace(/^\/tmp\b/, '/private/tmp');

      const macRes1 = await readPreviewFile({
        path: privateTmpFile,
        baseDir: tmpDir,
      });
      expect(macRes1.content).toBe('<p>macOS tmp ok</p>');

      const macRes2 = await readPreviewFile({
        path: tmpFile,
        baseDir: privateTmpDir,
      });
      expect(macRes2.content).toBe('<p>macOS tmp ok</p>');
    }

    const cfg = loadDaemonConfig({ TINA_DATA_DIR: dir, TINA_HTTP_PORT: '0' });
    const daemon = new TinaDaemon(cfg);
    await daemon.start();

    try {
      const base = daemon.httpTransport.baseUrl;
      const projA = daemon.services.store.createProject({ name: 'Proj A', rootPath: projectADir });
      daemon.services.store.createProject({ name: 'Proj B', rootPath: projectBDir });

      const sessA = daemon.services.store.createSession({
        botId: TINA_SYSTEM_BOT_ID,
        projectId: projA.id,
        kind: 'bot_main',
        title: 'Project A Session',
        harnessId: 'mock',
        modelId: 'mock-fast',
        worktreePath: worktreeDir,
      });

      // 2a. Cross-project absolute file:// path succeeds even when caller passes sessionId & baseDir from Project A / Worktree A
      const crossProjectRes = await callRpc<{ content: string; name: string }>(
        base,
        daemon.authToken,
        'preview.readFile',
        {
          path: path.join(projectBDir, 'deliverable.html'),
          baseDir: worktreeDir,
          sessionId: sessA.id,
        },
      );
      expect('result' in crossProjectRes).toBe(true);
      if ('result' in crossProjectRes) {
        expect(crossProjectRes.result.content).toBe('<h1>Project B</h1>');
      }

      // 2b. Main project repo file accessed from its worktree session via absolute path succeeds
      const worktreeToMainRes = await callRpc<{ content: string }>(
        base,
        daemon.authToken,
        'preview.readFile',
        {
          path: path.join(projectADir, 'a.txt'),
          baseDir: worktreeDir,
          sessionId: sessA.id,
        },
      );
      expect('result' in worktreeToMainRes).toBe(true);
      if ('result' in worktreeToMainRes) {
        expect(worktreeToMainRes.result.content).toBe('project A content');
      }

      // 2c. Worktree file accessed from a session in Project A via absolute path succeeds
      const mainToWorktreeRes = await callRpc<{ content: string }>(
        base,
        daemon.authToken,
        'preview.readFile',
        {
          path: path.join(worktreeDir, 'wt.ts'),
          baseDir: projectADir,
          sessionId: sessA.id,
        },
      );
      expect('result' in mainToWorktreeRes).toBe(true);
      if ('result' in mainToWorktreeRes) {
        expect(mainToWorktreeRes.result.content).toContain('wt = 1');
      }

      // 3. Forbidden system paths (/etc/hosts, ~/.ssh, ~/.tina, daemon.json, tina.db) & symlink escapes remain strictly FORBIDDEN
      const forbiddenTargets = [
        '/etc/hosts',
        path.join(os.homedir(), '.ssh', 'id_rsa'),
        path.join(os.homedir(), '.tina', 'run', 'daemon.json'),
        path.join(os.homedir(), '.tina', 'state', 'tina.db'),
        path.join(os.homedir(), '.tina', 'secret.txt'),
        cfg.runtimeInfoPath,
        cfg.dbPath,
        path.join(projectADir, 'escape-outside.txt'),
        path.join(outsideDir, 'secret.txt'),
      ];
      for (const targetPath of forbiddenTargets) {
        const res = await callRpc(base, daemon.authToken, 'preview.readFile', {
          path: targetPath,
          baseDir: projectADir,
          sessionId: sessA.id,
        });
        expect('error' in res, `Expected FORBIDDEN for ${targetPath}`).toBe(true);
        if ('error' in res) {
          expect(res.error.code).toBe(JsonRpcErrorCode.FORBIDDEN);
        }
      }
    } finally {
      await daemon.stop();
    }
  });
});
