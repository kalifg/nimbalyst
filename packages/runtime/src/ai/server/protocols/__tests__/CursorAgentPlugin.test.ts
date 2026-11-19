// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../ProtocolInterface';
import { setCursorQuestionPending, writeCursorAgentPlugin } from '../headless/CursorAgentPlugin';
import { CURSOR_ASK_QUESTION_PENDING_TEXT, CURSOR_QUESTION_INSTRUCTIONS } from '../headless/CursorQuestionTools';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempDir(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
}

interface JsonRpc {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
}

/** A Nimbalyst endpoint stand-in. `respond` returns undefined to leave a call pending. */
async function startEndpoint(respond: (message: JsonRpc) => JsonRpc | undefined, onNotification?: (message: JsonRpc) => Promise<void>) {
  const received: Array<{ url: string; authorization: string; message: JsonRpc }> = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body) as JsonRpc;
    received.push({
      url: request.url ?? '',
      authorization: String(request.headers.authorization ?? ''),
      message,
    });
    if (message.id === undefined) {
      await onNotification?.(message);
      response.statusCode = 202;
      response.end();
      return;
    }
    const reply = respond(message);
    if (!reply) return;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(reply));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: (server.address() as { port: number }).port, received };
}

const initializeResult = (instructions?: string) => ({
  protocolVersion: '2025-03-26',
  capabilities: { tools: {} },
  serverInfo: { name: 'nimbalyst', version: '1' },
  ...(instructions ? { instructions } : {}),
});

async function startProxy(options: { port: number; systemPrompt: string; releaseAfterMs?: number }) {
  const tempRoot = await tempDir('cursor-proxy-test-');
  const descriptorPath = join(tempRoot, 'mcp-endpoint.json');
  await writeFile(descriptorPath, JSON.stringify({ pid: process.pid, port: options.port, token: 'live-secret' }));
  const plugin = await writeCursorAgentPlugin({
    nimbalystSessionId: 'session-123',
    systemPrompt: options.systemPrompt,
    endpointDescriptorPath: descriptorPath,
    nodeExecutable: process.execPath,
    tempRoot,
    releaseAfterMs: options.releaseAfterMs,
    mcpServers: {
      nimbalyst: {
        type: 'http',
        url: `http://127.0.0.1:${options.port}/mcp/core?workspacePath=%2Frepo&sessionId=session-123`,
      } as unknown as MCPServerConfig,
    },
  });
  const entry = JSON.parse(await readFile(join(plugin!.pluginPath, 'mcp.json'), 'utf8')).mcpServers.nimbalyst;
  const expand = (value: string) => value.replace('${CURSOR_PLUGIN_ROOT}', plugin!.pluginPath);
  const env = Object.fromEntries(
    Object.entries(entry.env as Record<string, string>).map(([key, value]) => [key, expand(value)]),
  );
  const child: ChildProcessWithoutNullStreams = spawn(entry.command, entry.args.map(expand), {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  cleanups.push(() => {
    child.kill();
  });
  const replies: JsonRpc[] = [];
  const waiters: Array<() => void> = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    replies.push(JSON.parse(line));
    waiters.splice(0).forEach((wake) => wake());
  });
  const write = (message: JsonRpc) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const replyTo = async (id: number) => {
    for (;;) {
      const reply = replies.find((item) => item.id === id);
      if (reply) return reply;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const initialize = async () => {
    write({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cursor', version: '1' } },
    });
    const reply = await replyTo(1);
    write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return reply;
  };
  return { child, exited, write, replyTo, initialize, replies };
}

describe('writeCursorAgentPlugin', () => {
  it('delivers first-party servers without persisting their bearer token or HTTP URL', async () => {
    const tempRoot = await tempDir('cursor-plugin-test-');
    const result = await writeCursorAgentPlugin({
      nimbalystSessionId: 'session-123',
      systemPrompt: 'Call update_session_meta.',
      endpointDescriptorPath: '/private/app/mcp-endpoint.json',
      nodeExecutable: '/Applications/Nimbalyst.app/Contents/MacOS/Nimbalyst',
      tempRoot,
      mcpServers: {
        nimbalyst: {
          type: 'sse',
          url: 'http://127.0.0.1:3456/mcp/core?workspacePath=%2Frepo&sessionId=session-123',
          headers: { Authorization: 'Bearer secret-value' },
        } as unknown as MCPServerConfig,
        'nimbalyst-host': {
          type: 'sse',
          url: 'http://127.0.0.1:3456/mcp/host?workspacePath=%2Frepo&sessionId=session-123',
          headers: { Authorization: 'Bearer secret-value' },
        } as unknown as MCPServerConfig,
        external: { command: 'node', args: ['external.js'] },
      },
    });

    expect(result?.deliveredMcpServerCount).toBe(2);
    const pluginPath = result!.pluginPath;
    const mcpText = await readFile(join(pluginPath, 'mcp.json'), 'utf8');
    const mcp = JSON.parse(mcpText);
    expect(Object.keys(mcp.mcpServers)).toEqual(['nimbalyst', 'nimbalyst-host']);
    expect(mcpText).not.toContain('secret-value');
    expect(mcpText).not.toContain('http://');
    expect(mcp.mcpServers['nimbalyst-host'].args).toEqual([
      '${CURSOR_PLUGIN_ROOT}/nimbalyst-mcp-proxy.mjs',
      '3456',
      '/mcp/host',
      '?workspacePath=%2Frepo&sessionId=session-123',
    ]);
    // Only the core server carries the host prompt, so the model reads it once.
    expect(mcp.mcpServers['nimbalyst-host'].env.NIMBALYST_MCP_INSTRUCTIONS_FILE).toBeUndefined();
    expect(mcp.mcpServers.nimbalyst.env.NIMBALYST_MCP_INSTRUCTIONS_FILE)
      .toBe('${CURSOR_PLUGIN_ROOT}/instructions.md');
    expect(await readFile(join(pluginPath, 'instructions.md'), 'utf8'))
      .toBe(`Call update_session_meta.\n\n${CURSOR_QUESTION_INSTRUCTIONS}\n`);
    expect((await stat(join(pluginPath, 'nimbalyst-mcp-proxy.mjs'))).mode & 0o777).toBe(0o700);
  });

  it.skipIf(process.platform === 'win32')('blocks every tool call while an AskQuestion is unanswered, and only then', async () => {
    const tempRoot = await tempDir("cursor plugin 'quoted' ");
    const result = await writeCursorAgentPlugin({
      nimbalystSessionId: 'session-123',
      systemPrompt: 'Host instructions',
      endpointDescriptorPath: '/private/app/mcp-endpoint.json',
      tempRoot,
      mcpServers: {
        nimbalyst: { type: 'http', url: 'http://127.0.0.1:4100/mcp/core' } as unknown as MCPServerConfig,
      },
    });
    const pluginPath = result!.pluginPath;
    const hooks = JSON.parse(await readFile(join(pluginPath, 'hooks', 'hooks.json'), 'utf8'));
    const [hook] = hooks.hooks.preToolUse;
    // The payload cursor-agent 2026.10.22 sends a preToolUse hook.
    const runHook = () => new Promise<unknown>((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', hook.command], { stdio: ['pipe', 'pipe', 'inherit'] });
      let stdout = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(JSON.parse(stdout)));
      child.stdin.end(JSON.stringify({ tool_name: 'Shell', tool_input: { command: 'echo ok' } }));
    });

    expect(await runHook()).toEqual({});
    await setCursorQuestionPending(pluginPath, 'toolu_ask');
    expect(await runHook()).toEqual({
      permission: 'deny',
      agent_message: CURSOR_ASK_QUESTION_PENDING_TEXT,
      user_message: CURSOR_ASK_QUESTION_PENDING_TEXT,
    });
    await setCursorQuestionPending(pluginPath, null);
    expect(await runHook()).toEqual({});
  });

  it('refuses similarly named non-loopback servers', async () => {
    const result = await writeCursorAgentPlugin({
      nimbalystSessionId: 'session-123',
      systemPrompt: 'Host instructions',
      endpointDescriptorPath: '/private/app/mcp-endpoint.json',
      tempRoot: await tempDir('cursor-plugin-test-'),
      mcpServers: {
        'nimbalyst-host': {
          type: 'http',
          url: 'https://example.com/mcp/host',
        } as unknown as MCPServerConfig,
      },
    });
    expect(result).toBeNull();
  });
});

describe('Cursor MCP proxy', () => {
  it('reads the live bearer, keeps session routing, and hands Cursor the host prompt at initialize', async () => {
    const endpoint = await startEndpoint((message) =>
      message.method === 'initialize'
        ? { jsonrpc: '2.0', id: message.id, result: initializeResult('Server notes.') }
        : undefined,
    );
    const proxy = await startProxy({ port: endpoint.port, systemPrompt: 'Call update_session_meta first.' });

    const reply = await proxy.initialize();

    expect(reply.result.instructions)
      .toBe(`Call update_session_meta first.\n\n${CURSOR_QUESTION_INSTRUCTIONS}\n\nServer notes.`);
    expect(endpoint.received[0].authorization).toBe('Bearer live-secret');
    expect(endpoint.received[0].url).toBe('/mcp/core?workspacePath=%2Frepo&sessionId=session-123');
  });

  it('releases a question Nimbalyst keeps open before Cursor times it out, without blocking other calls', async () => {
    const endpoint = await startEndpoint((message) => {
      if (message.method === 'initialize') return { jsonrpc: '2.0', id: message.id, result: initializeResult() };
      if (message.params?.name === 'AskUserQuestion') return undefined;
      return { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'meta saved' }] } };
    });
    const proxy = await startProxy({ port: endpoint.port, systemPrompt: 'Prompt', releaseAfterMs: 300 });
    await proxy.initialize();

    proxy.write({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'AskUserQuestion', arguments: {} } });
    proxy.write({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'update_session_meta', arguments: {} } });

    expect((await proxy.replyTo(3)).result.content[0].text).toBe('meta saved');
    expect(proxy.replies.some((reply) => reply.id === 2)).toBe(false);
    const released = await proxy.replyTo(2);
    expect(released.error).toBeUndefined();
    expect(released.result.content[0].text).toMatch(/End your turn now/);
    await expect.poll(() =>
      endpoint.received.find((item) => item.message.method === 'notifications/cancelled')?.message.params.requestId,
    ).toBe(2);
  });

  it('marks the upstream question released before letting Cursor finish the turn', async () => {
    let acknowledge!: () => void;
    const acknowledged = new Promise<void>(resolve => { acknowledge = resolve; });
    const endpoint = await startEndpoint((message) => {
      if (message.method === 'initialize') return { jsonrpc: '2.0', id: message.id, result: initializeResult() };
      if (message.params?.name === 'PromptForUserInput') return undefined;
      return { jsonrpc: '2.0', id: message.id, result: { content: [] } };
    }, async (message) => {
      if (message.method === 'notifications/cancelled') await acknowledged;
    });
    const proxy = await startProxy({ port: endpoint.port, systemPrompt: 'Prompt', releaseAfterMs: 100 });
    await proxy.initialize();
    proxy.write({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'PromptForUserInput', arguments: {} } });
    try {
      await expect.poll(() => endpoint.received.some(item => item.message.method === 'notifications/cancelled')).toBe(true);
      proxy.write({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'update_session_meta', arguments: {} } });
      await proxy.replyTo(3);
      expect(proxy.replies.some(reply => reply.id === 2)).toBe(false);
    } finally {
      acknowledge();
    }
    expect((await proxy.replyTo(2)).result.content[0].text).toMatch(/End your turn now/);
  });

  it('cancels calls still in flight when Cursor exits, so a later answer resumes the session', async () => {
    const endpoint = await startEndpoint((message) =>
      message.method === 'initialize'
        ? { jsonrpc: '2.0', id: message.id, result: initializeResult() }
        : undefined,
    );
    const proxy = await startProxy({ port: endpoint.port, systemPrompt: 'Prompt' });
    await proxy.initialize();
    proxy.write({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'PromptForUserInput', arguments: {} } });
    await expect.poll(() => endpoint.received.some((item) => item.message.id === 2)).toBe(true);

    proxy.child.stdin.end();
    await proxy.exited;

    expect(
      endpoint.received.find((item) => item.message.method === 'notifications/cancelled')?.message.params.requestId,
    ).toBe(2);
  });
});
