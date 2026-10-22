// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '../ProtocolInterface';
import { writeCursorAgentPlugin } from '../headless/CursorAgentPlugin';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('writeCursorAgentPlugin', () => {
  it('delivers first-party servers without persisting their bearer token or HTTP URL', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'cursor-plugin-test-'));
    tempDirs.push(tempRoot);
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
    expect(mcp.mcpServers.nimbalyst.args).toEqual([
      '${CURSOR_PLUGIN_ROOT}/nimbalyst-mcp-proxy.mjs',
      '3456',
      '/mcp/core',
      '?workspacePath=%2Frepo&sessionId=session-123',
    ]);
    expect(mcp.mcpServers.nimbalyst.env).toEqual({
      ELECTRON_RUN_AS_NODE: '1',
      NIMBALYST_MCP_ENDPOINT_DESCRIPTOR: '/private/app/mcp-endpoint.json',
    });
    expect(await readFile(join(pluginPath, 'rules', 'nimbalyst.mdc'), 'utf8'))
      .toContain('alwaysApply: true');
    expect((await stat(join(pluginPath, 'nimbalyst-mcp-proxy.mjs'))).mode & 0o777)
      .toBe(0o700);
  });

  it('refuses similarly named non-loopback servers', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'cursor-plugin-test-'));
    tempDirs.push(tempRoot);
    const result = await writeCursorAgentPlugin({
      nimbalystSessionId: 'session-123',
      systemPrompt: 'Host instructions',
      endpointDescriptorPath: '/private/app/mcp-endpoint.json',
      tempRoot,
      mcpServers: {
        'nimbalyst-host': {
          type: 'http',
          url: 'https://example.com/mcp/host',
        } as unknown as MCPServerConfig,
      },
    });
    expect(result).toBeNull();
  });

  it('reads the live bearer from the descriptor and preserves session routing', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'cursor-proxy-test-'));
    tempDirs.push(tempRoot);
    const descriptorPath = join(tempRoot, 'mcp-endpoint.json');
    let observedAuthorization = '';
    let observedUrl = '';
    const server = createServer(async (request, response) => {
      observedAuthorization = String(request.headers.authorization ?? '');
      observedUrl = request.url ?? '';
      for await (const _chunk of request) { /* drain */ }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'test', version: '1' } },
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    await writeFile(
      descriptorPath,
      JSON.stringify({ pid: process.pid, port, token: 'live-secret' }),
    );
    const plugin = await writeCursorAgentPlugin({
      nimbalystSessionId: 'session-123',
      systemPrompt: 'Host instructions',
      endpointDescriptorPath: descriptorPath,
      nodeExecutable: process.execPath,
      tempRoot,
      mcpServers: {
        nimbalyst: {
          type: 'http',
          url: `http://127.0.0.1:${port}/mcp/core?workspacePath=%2Frepo&sessionId=session-123`,
        } as unknown as MCPServerConfig,
      },
    });
    const config = JSON.parse(await readFile(join(plugin!.pluginPath, 'mcp.json'), 'utf8'));
    const entry = config.mcpServers.nimbalyst;
    const child = spawn(entry.command, [
      join(plugin!.pluginPath, 'nimbalyst-mcp-proxy.mjs'),
      ...entry.args.slice(1),
    ], { env: { ...process.env, ...entry.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const output = new Promise<string>((resolve, reject) => {
      child.stdout.once('data', (chunk) => resolve(String(chunk)));
      child.once('error', reject);
    });
    child.stdin.end(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    })}\n`);
    await expect(output).resolves.toContain('"protocolVersion":"2025-03-26"');
    expect(observedAuthorization).toBe('Bearer live-secret');
    expect(observedUrl).toBe('/mcp/core?workspacePath=%2Frepo&sessionId=session-123');
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
