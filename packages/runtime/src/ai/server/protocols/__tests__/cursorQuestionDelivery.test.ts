// @vitest-environment node
/**
 * Cursor Agent questions must reach the user as open, answerable forms.
 *
 * The fixture is shaped from records `cursor-agent` 2026.10.22 wrote to the
 * session DB: a built-in `AskQuestion` the CLI rejected 64ms after it started,
 * and a Nimbalyst PromptForUserInput whose call the MCP proxy released at 50s.
 * Both are projected exactly as the desktop and mobile transcripts do.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { rm } from 'fs/promises';
import path from 'path';
import { projectRawMessagesToViewMessages } from '../../transcript/projectRawMessages';
import type { RawMessage } from '../../transcript/TranscriptTransformer';
import { partitionUnansweredQuestions } from '../../interactivePromptTools';
import { mapCursorRecord } from '../headless/CursorAgentRecordMapper';
import { CURSOR_QUESTION_RELEASE_TEXT, cursorAskQuestionStartId } from '../headless/CursorQuestionTools';
import { CURSOR_MCP_PROXY_SOURCE } from '../headless/CursorAgentPlugin';
import { CursorAgentProtocol } from '../CursorAgentProtocol';
import type { HeadlessNdjsonItem } from '../headless/HeadlessNdjsonProcess';
import type { MCPServerConfig, ProtocolEvent } from '../ProtocolInterface';

const FIXTURE = path.join(__dirname, '..', '..', 'transcript', '__tests__', 'fixtures', 'cursorAgentQuestions.ndjson');
const ASK_QUESTION_ID = 'toolu_01GVtvtFhgrYVxg1ticVZBJv';
const RELEASED_FORM_ID = 'toolu_vrtx_018Qqnt3gJaKbiLNoaSUbcQd';

function records(): Array<Record<string, unknown>> {
  return readFileSync(FIXTURE, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function rows(extraInputs: string[] = []): RawMessage[] {
  const base = new Date('2026-10-25T17:15:00Z').getTime();
  const all: RawMessage[] = [
    { direction: 'input', content: 'Draft the north star, then ask me.' },
    ...records().map((record) => ({ direction: 'output' as const, content: JSON.stringify(record) })),
    ...extraInputs.map((content) => ({ direction: 'input' as const, content })),
  ].map((row, index) => ({
    id: index + 1,
    sessionId: 'cursor-session',
    source: 'cursor-agent',
    createdAt: new Date(base + index * 1000),
    ...row,
  }) as RawMessage);
  return all;
}

async function project(extraInputs: string[] = []) {
  return projectRawMessagesToViewMessages(rows(extraInputs), 'cursor-agent');
}

describe('a released Nimbalyst form in a Cursor session', () => {
  it('stays open: the proxy release text is not an answer', async () => {
    const messages = await project();
    const form = messages.find((m) => m.toolCall?.providerToolCallId === RELEASED_FORM_ID);
    expect(form?.toolCall?.toolName).toBe('mcp__nimbalyst__PromptForUserInput');
    expect(form?.toolCall?.result).toBeUndefined();
    expect(partitionUnansweredQuestions(messages).open.map((q) => q.id)).toContain(RELEASED_FORM_ID);
  });

  it('closes when the user sends a new message instead of answering', async () => {
    const messages = await project(['Never mind, keep going.']);
    expect(partitionUnansweredQuestions(messages).superseded.map((q) => q.id)).toContain(RELEASED_FORM_ID);
  });

  it('is released with the text the mapper recognises', () => {
    expect(CURSOR_MCP_PROXY_SOURCE).toContain(JSON.stringify(CURSOR_QUESTION_RELEASE_TEXT));
  });
});

describe('Cursor\'s built-in AskQuestion', () => {
  it('becomes an open PromptForUserInput form with the agent\'s ids', async () => {
    const messages = await project();
    const form = messages.find((m) => m.toolCall?.providerToolCallId === ASK_QUESTION_ID);
    expect(form?.toolCall).toMatchObject({
      toolName: 'mcp__nimbalyst__PromptForUserInput',
      arguments: {
        title: 'Color preference',
        fields: [
          {
            type: 'singleSelect',
            id: 'color',
            label: 'Which color do you prefer?',
            options: [{ id: 'red', label: 'Red' }, { id: 'blue', label: 'Blue' }],
            allowOther: true,
          },
          {
            type: 'multiSelect',
            id: 'extras',
            label: 'Which extras?',
            items: [{ id: 'stripes', title: 'Stripes' }, { id: 'dots', title: 'Dots' }],
          },
        ],
      },
    });
    // The CLI's automatic "Questions skipped by the user" is not the user's answer.
    expect(form?.toolCall?.result).toBeUndefined();
    expect(partitionUnansweredQuestions(messages).open.map((q) => q.id)).toContain(ASK_QUESTION_ID);
  });

  it('is recognised when it starts, before the CLI rejects it', () => {
    const [, started, completed] = records();
    expect(cursorAskQuestionStartId(started)).toBe(ASK_QUESTION_ID);
    expect(cursorAskQuestionStartId(completed)).toBeNull();
    expect(mapCursorRecord(completed)).toEqual([]);
  });
});

describe('a Cursor turn that calls AskQuestion', () => {
  const pluginPaths: string[] = [];
  afterEach(async () => {
    for (const pluginPath of pluginPaths.splice(0)) await rm(pluginPath, { recursive: true, force: true });
  });

  it('blocks the agent\'s tools from the moment it asks until the turn ends', async () => {
    const [, started, completed, , , result] = records();
    let marker = '';
    const markerSeen: boolean[] = [];
    const protocol = new CursorAgentProtocol({
      createChat: async () => 'chat-1',
      runNdjson: async function* (): AsyncGenerator<HeadlessNdjsonItem> {
        markerSeen.push(existsSync(marker));
        yield { kind: 'record', value: started };
        // The CLI's rejection and the agent's next tool call come after this.
        markerSeen.push(existsSync(marker));
        yield { kind: 'record', value: completed };
        yield { kind: 'record', value: result };
      },
    });
    const session = await protocol.createSession({
      workspacePath: '/repo',
      systemPrompt: 'Host instructions',
      mcpServers: {
        nimbalyst: { type: 'http', url: 'http://127.0.0.1:4100/mcp/core' } as unknown as MCPServerConfig,
      },
      raw: {
        nimbalystSessionId: `ask-question-${process.pid}-${Date.now()}`,
        mcpEndpointDescriptorPath: '/private/app/mcp-endpoint.json',
      },
    });
    const pluginPath = String((session.raw as { pluginPath?: string }).pluginPath);
    pluginPaths.push(pluginPath);
    marker = path.join(pluginPath, 'question-pending');

    const events: ProtocolEvent[] = [];
    for await (const event of protocol.sendMessage(session, { content: 'Ask me.' })) events.push(event);

    expect(markerSeen).toEqual([false, true]);
    expect(existsSync(marker)).toBe(false);
    expect(events.find((event) => event.type === 'tool_call')?.toolCall).toMatchObject({
      id: ASK_QUESTION_ID,
      name: 'mcp__nimbalyst__PromptForUserInput',
    });
    expect(events.some((event) => event.type === 'tool_result')).toBe(false);
    expect(events.some((event) => event.type === 'complete')).toBe(true);
  });
});
