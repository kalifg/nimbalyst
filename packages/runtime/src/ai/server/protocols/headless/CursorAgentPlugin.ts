import { createHash } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MCPServerConfig } from '../ProtocolInterface';
import { MCP_CORE } from '../../services/mcpTopology';
import { INTERACTIVE_PROMPT_RELEASE_REASON } from '../../interactivePromptTools';
import {
  CURSOR_ASK_QUESTION_PENDING_TEXT,
  CURSOR_QUESTION_INSTRUCTIONS,
  CURSOR_QUESTION_RELEASE_TEXT,
} from './CursorQuestionTools';

export interface CursorAgentPluginOptions {
  nimbalystSessionId: string;
  systemPrompt: string;
  mcpServers: Record<string, MCPServerConfig>;
  endpointDescriptorPath: string;
  nodeExecutable?: string;
  tempRoot?: string;
  releaseAfterMs?: number;
}

export interface CursorAgentPluginResult {
  pluginPath: string;
  deliveredMcpServerCount: number;
}

const INTERNAL_SERVER_PREFIX = 'nimbalyst';

/**
 * cursor-agent fails every MCP call after 60s (`MCP error -32001`), sends no
 * progress token, and offers no timeout setting outside `cursor-agent worker`.
 * Questions that stay answerable after their call is abandoned are released
 * before that, so the agent ends its turn instead of reading a timeout.
 */
export const CURSOR_RELEASED_QUESTION_TOOLS: readonly string[] = ['AskUserQuestion', 'PromptForUserInput'];
export const CURSOR_QUESTION_RELEASE_AFTER_MS = 50_000;

/**
 * Present while the running turn has asked an `AskQuestion` the user has not
 * answered. The plugin's `preToolUse` hook then denies every tool call, so the
 * agent ends its turn instead of acting on the CLI's false "skipped" result.
 * Killing the process is no substitute: cursor-agent saves a chat turn only
 * when it ends, so a killed turn drops even the user's prompt from the chat
 * (measured on 2026.10.22 with SIGTERM and SIGINT).
 */
const QUESTION_PENDING_MARKER = 'question-pending';
const QUESTION_PENDING_DENIAL = 'question-pending-denial.json';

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
  await mkdir(manifestDir, { recursive: true, mode: 0o700 });

  const proxyPath = join(pluginPath, 'nimbalyst-mcp-proxy.mjs');
  const hooksDir = join(pluginPath, 'hooks');
  await mkdir(hooksDir, { recursive: true, mode: 0o700 });
  const manifest = {
    name: `nimbalyst-session-${sessionHash}`,
    version: '1.0.0',
    description: 'Nimbalyst session tools for Cursor Agent',
  };
  await Promise.all([
    writePrivateJson(join(manifestDir, 'plugin.json'), manifest),
    writePrivateJson(join(pluginPath, 'mcp.json'), { mcpServers: servers }),
    // The CLI ignores plugin rules (measured on 2026.10.22), but it does put
    // an MCP server's `initialize` instructions in front of the model.
    writeFile(join(pluginPath, 'instructions.md'), `${options.systemPrompt}\n\n${CURSOR_QUESTION_INSTRUCTIONS}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    }),
    writePrivateJson(join(hooksDir, 'hooks.json'), buildQuestionHooks(pluginPath)),
    writePrivateJson(join(pluginPath, QUESTION_PENDING_DENIAL), {
      permission: 'deny',
      agent_message: CURSOR_ASK_QUESTION_PENDING_TEXT,
      user_message: CURSOR_ASK_QUESTION_PENDING_TEXT,
    }),
    rm(join(pluginPath, QUESTION_PENDING_MARKER), { force: true }),
    writeFile(proxyPath, CURSOR_MCP_PROXY_SOURCE, { encoding: 'utf8', mode: 0o700 }),
  ]);
  await chmod(proxyPath, 0o700);

  return { pluginPath, deliveredMcpServerCount };
}

/** Record (or with null, clear) the unanswered `AskQuestion` of the running turn. */
export async function setCursorQuestionPending(pluginPath: string, callId: string | null): Promise<void> {
  const marker = join(pluginPath, QUESTION_PENDING_MARKER);
  if (callId === null) {
    await rm(marker, { force: true });
    return;
  }
  await writeFile(marker, `${callId}\n`, { encoding: 'utf8', mode: 0o600 });
}

/**
 * cursor-agent runs hook commands through the shell, once per tool call, so
 * the check stays a file test rather than a Node start. Windows gets no hook,
 * only the instructions, until its hook shell has been measured.
 */
function buildQuestionHooks(pluginPath: string): Record<string, unknown> {
  if (process.platform === 'win32') return { version: 1, hooks: {} };
  const marker = shellQuote(join(pluginPath, QUESTION_PENDING_MARKER));
  const denial = shellQuote(join(pluginPath, QUESTION_PENDING_DENIAL));
  return {
    version: 1,
    hooks: {
      preToolUse: [{
        command: `if [ -e ${marker} ]; then cat ${denial}; else printf '{}'; fi`,
        timeout: 10,
      }],
    },
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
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
        ...(name === MCP_CORE
          ? {
              NIMBALYST_MCP_INSTRUCTIONS_FILE: '${CURSOR_PLUGIN_ROOT}/instructions.md',
              NIMBALYST_MCP_RELEASED_TOOLS: CURSOR_RELEASED_QUESTION_TOOLS.join(','),
              NIMBALYST_MCP_RELEASE_AFTER_MS: String(
                options.releaseAfterMs ?? CURSOR_QUESTION_RELEASE_AFTER_MS,
              ),
            }
          : {}),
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
const instructionsPath = process.env.NIMBALYST_MCP_INSTRUCTIONS_FILE;
const releasedTools = new Set((process.env.NIMBALYST_MCP_RELEASED_TOOLS || '').split(',').filter(Boolean));
const releaseAfterMs = Number(process.env.NIMBALYST_MCP_RELEASE_AFTER_MS) || 50000;
const RELEASE_TEXT = ${JSON.stringify(CURSOR_QUESTION_RELEASE_TEXT)};
const RELEASE_REASON = ${JSON.stringify(INTERACTIVE_PROMPT_RELEASE_REASON)};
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
let ready = Promise.resolve();
let notificationsSent = ready;
let reinitializing = null;
const inFlight = new Map();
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

async function post(message, signal) {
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
    signal,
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

function assertOk(response) {
  if (response.status >= 400) {
    throw new Error('HTTP ' + response.status + ': ' + (response.text || '').slice(0, 300));
  }
}

function withInstructions(item) {
  if (!instructionsPath || !item.result) return item;
  const instructions = [readFileSync(instructionsPath, 'utf8').trim(), item.result.instructions]
    .filter(Boolean)
    .join('\\n\\n');
  return { ...item, result: { ...item.result, instructions } };
}

async function initialize(message) {
  initMessage = { ...message, id: '__proxy_init__' };
  mcpSessionId = null;
  const response = await post(message);
  assertOk(response);
  for (const item of response.messages) {
    if (item.id !== message.id) {
      send(item);
      continue;
    }
    if (item.result?.protocolVersion) protocolVersion = item.result.protocolVersion;
    send(withInstructions(item));
  }
}

function reinitialize() {
  reinitializing ??= (async () => {
    mcpSessionId = null;
    const response = await post(initMessage);
    if (response.status !== 200) throw new Error('reinitialize failed: HTTP ' + response.status);
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  })().finally(() => {
    reinitializing = null;
  });
  return reinitializing;
}

async function cancelUpstream(requestId, reason) {
  try {
    await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason } }, AbortSignal.timeout(5000));
  } catch (error) {
    log('Could not cancel request ' + requestId + ': ' + error.message);
  }
}

function abandon(requestId) {
  const call = inFlight.get(requestId);
  if (!call) return null;
  inFlight.delete(requestId);
  clearTimeout(call.releaseTimer);
  return call;
}

async function release(requestId) {
  const call = abandon(requestId);
  if (!call) return;
  // Mark the question released before Cursor can finish the turn and clear it.
  await cancelUpstream(requestId, RELEASE_REASON);
  send({ jsonrpc: '2.0', id: requestId, result: { content: [{ type: 'text', text: RELEASE_TEXT }] } });
  call.controller.abort();
}

async function forward(message) {
  const isRequest = message.method !== undefined && message.id !== undefined;
  const call = { controller: new AbortController(), releaseTimer: undefined };
  if (isRequest) {
    inFlight.set(message.id, call);
    if (message.method === 'tools/call' && releasedTools.has(message.params?.name)) {
      call.releaseTimer = setTimeout(() => void release(message.id), releaseAfterMs);
    }
  }
  const isLive = () => !isRequest || inFlight.get(message.id) === call;
  try {
    let response = await post(message, call.controller.signal);
    if ((response.status === 401 || response.status === 404) && initMessage) {
      await reinitialize();
      response = await post(message, call.controller.signal);
    }
    if (!isLive()) return;
    assertOk(response);
    for (const item of response.messages) send(item);
  } catch (error) {
    if (!isLive()) return;
    log(error.message);
    if (isRequest) send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message } });
  } finally {
    if (isRequest && isLive()) abandon(message.id);
  }
}

async function cancel(message) {
  const call = abandon(message.params?.requestId);
  await forward(message);
  call?.controller.abort();
}

function dispatch(message) {
  if (message.method === 'initialize') {
    ready = initialize(message).catch((error) => {
      log(error.message);
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: error.message } });
    });
    notificationsSent = ready;
    return;
  }
  if (message.method === 'notifications/cancelled') {
    notificationsSent = notificationsSent.then(() => cancel(message));
    return;
  }
  if (message.id === undefined) {
    notificationsSent = notificationsSent.then(() => forward(message));
    return;
  }
  // Requests run concurrently so a question waiting on the user never holds
  // up the calls behind it; they only wait for earlier notifications.
  void notificationsSent.then(() => forward(message));
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const calls = [...inFlight.keys()].map((requestId) => [requestId, abandon(requestId)]);
  await Promise.all(calls.map(([requestId]) => cancelUpstream(requestId, 'Cursor Agent exited')));
  for (const [, call] of calls) call.controller.abort();
  process.exit(0);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\\n')) !== -1) {
    const line = input.slice(0, newline);
    input = input.slice(newline + 1);
    if (!line.trim()) continue;
    try {
      dispatch(JSON.parse(line));
    } catch {
      log('Ignoring non-JSON input');
    }
  }
});
process.stdin.on('end', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
`;
