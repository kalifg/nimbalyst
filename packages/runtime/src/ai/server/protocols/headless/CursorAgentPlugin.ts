import { createHash } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MCPServerConfig } from '../ProtocolInterface';

export interface CursorAgentPluginOptions {
  nimbalystSessionId: string;
  systemPrompt: string;
  mcpServers: Record<string, MCPServerConfig>;
  endpointDescriptorPath: string;
  nodeExecutable?: string;
  tempRoot?: string;
}

export interface CursorAgentPluginResult {
  pluginPath: string;
  deliveredMcpServerCount: number;
}

const INTERNAL_SERVER_PREFIX = 'nimbalyst';

export async function writeCursorAgentPlugin(
  options: CursorAgentPluginOptions,
): Promise<CursorAgentPluginResult | null> {
  const servers = buildPluginMcpServers(options);
  const deliveredMcpServerCount = Object.keys(servers).length;
  if (deliveredMcpServerCount === 0) return null;

  const sessionHash = createHash('sha256')
    .update(options.nimbalystSessionId)
    .digest('hex')
    .slice(0, 24);
  const pluginPath = join(
    options.tempRoot ?? tmpdir(),
    'nimbalyst-cursor-agent',
    sessionHash,
  );
  const manifestDir = join(pluginPath, '.cursor-plugin');
  const rulesDir = join(pluginPath, 'rules');
  await Promise.all([
    mkdir(manifestDir, { recursive: true, mode: 0o700 }),
    mkdir(rulesDir, { recursive: true, mode: 0o700 }),
  ]);

  const proxyPath = join(pluginPath, 'nimbalyst-mcp-proxy.mjs');
  const manifest = {
    name: `nimbalyst-session-${sessionHash}`,
    version: '1.0.0',
    description: 'Nimbalyst session tools for Cursor Agent',
  };
  await Promise.all([
    writePrivateJson(join(manifestDir, 'plugin.json'), manifest),
    writePrivateJson(join(pluginPath, 'mcp.json'), { mcpServers: servers }),
    writeFile(
      join(rulesDir, 'nimbalyst.mdc'),
      `---\ndescription: Nimbalyst host integration\nalwaysApply: true\n---\n\n${options.systemPrompt}\n`,
      { encoding: 'utf8', mode: 0o600 },
    ),
    writeFile(proxyPath, CURSOR_MCP_PROXY_SOURCE, { encoding: 'utf8', mode: 0o700 }),
  ]);
  await chmod(proxyPath, 0o700);

  return { pluginPath, deliveredMcpServerCount };
}

function buildPluginMcpServers(
  options: CursorAgentPluginOptions,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, config] of Object.entries(options.mcpServers)) {
    if (!isNimbalystLoopbackServer(name, config)) continue;
    const url = new URL(String(config.url));
    result[name] = {
      command: options.nodeExecutable ?? process.execPath,
      args: [
        '${CURSOR_PLUGIN_ROOT}/nimbalyst-mcp-proxy.mjs',
        url.port,
        url.pathname,
        url.search,
      ],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        NIMBALYST_MCP_ENDPOINT_DESCRIPTOR: options.endpointDescriptorPath,
      },
    };
  }
  return result;
}

function isNimbalystLoopbackServer(name: string, config: MCPServerConfig): boolean {
  if (name !== INTERNAL_SERVER_PREFIX && !name.startsWith(`${INTERNAL_SERVER_PREFIX}-`)) {
    return false;
  }
  if (typeof config.url !== 'string') return false;
  try {
    const url = new URL(config.url);
    return url.protocol === 'http:'
      && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
      && url.pathname.startsWith('/mcp');
  } catch {
    return false;
  }
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export const CURSOR_MCP_PROXY_SOURCE = `#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const descriptorPath = process.env.NIMBALYST_MCP_ENDPOINT_DESCRIPTOR;
const targetPort = process.argv[2];
const targetPath = process.argv[3];
const targetSearch = process.argv[4] || '';
if (!descriptorPath || !/^\\d+$/.test(targetPort || '') || !targetPath?.startsWith('/mcp')) {
  process.stderr.write('[nimbalyst-mcp] Missing or invalid endpoint descriptor arguments\\n');
  process.exit(1);
}
const targetUrl = new URL(targetPath + targetSearch, 'http://127.0.0.1:' + targetPort);

let initMessage = null;
let protocolVersion = null;
let mcpSessionId = null;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const log = (message) => process.stderr.write('[nimbalyst-mcp] ' + message + '\\n');

function readDescriptor() {
  let descriptor;
  try {
    descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'));
  } catch {
    throw new Error('Nimbalyst is not running (endpoint descriptor unavailable)');
  }
  try {
    process.kill(descriptor.pid, 0);
  } catch {
    throw new Error('Nimbalyst is not running (stale endpoint descriptor)');
  }
  return descriptor;
}

async function post(message) {
  const descriptor = readDescriptor();
  const headers = {
    Authorization: 'Bearer ' + descriptor.token,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (mcpSessionId) headers['Mcp-Session-Id'] = mcpSessionId;
  if (protocolVersion) headers['Mcp-Protocol-Version'] = protocolVersion;
  const response = await fetch(targetUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(message),
  });
  const nextSessionId = response.headers.get('mcp-session-id');
  if (nextSessionId) mcpSessionId = nextSessionId;
  if (response.status === 202) return { status: 202, messages: [] };
  const text = await response.text();
  if (!response.ok) return { status: response.status, messages: [], text };
  const messages = [];
  if ((response.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const event of text.split(/\\r?\\n\\r?\\n/)) {
      const data = event
        .split(/\\r?\\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\\n');
      if (data) messages.push(JSON.parse(data));
    }
  } else if (text.trim()) {
    const parsed = JSON.parse(text);
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  }
  return { status: response.status, messages };
}

async function reinitialize() {
  mcpSessionId = null;
  const response = await post(initMessage);
  if (response.status !== 200) throw new Error('reinitialize failed: HTTP ' + response.status);
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

async function handle(message) {
  if (message.method === 'initialize') {
    initMessage = { ...message, id: '__proxy_init__' };
    mcpSessionId = null;
  }
  let response = await post(message);
  if (
    (response.status === 401 || response.status === 404) &&
    initMessage &&
    message.method !== 'initialize'
  ) {
    await reinitialize();
    response = await post(message);
  }
  if (response.status >= 400) {
    throw new Error('HTTP ' + response.status + ': ' + (response.text || '').slice(0, 300));
  }
  for (const item of response.messages) {
    if (
      message.method === 'initialize' &&
      item.id === message.id &&
      item.result?.protocolVersion
    ) {
      protocolVersion = item.result.protocolVersion;
    }
    send(item);
  }
}

let queue = Promise.resolve();
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\\n')) !== -1) {
    const line = input.slice(0, newline);
    input = input.slice(newline + 1);
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log('Ignoring non-JSON input');
      continue;
    }
    queue = queue.then(() => handle(message)).catch((error) => {
      log(error.message);
      if (message.id !== undefined && message.method) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: error.message },
        });
      }
    });
  }
});
process.stdin.on('end', () => queue.then(() => process.exit(0)));
`;
