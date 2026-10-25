import type {
  RequestUserInputArgs,
  RequestUserInputField,
} from '../../providers/shared/requestUserInputTypes';

/**
 * How a Cursor Agent question reaches the user. Pure, so the transcript parser
 * can share it with the live stream in every bundle, mobile included.
 *
 * Two ways in, one form out:
 * - Nimbalyst's own question tools, whose call the MCP proxy releases at 50s
 *   with `CURSOR_QUESTION_RELEASE_TEXT` because Cursor fails MCP calls at 60s.
 *   That text is not an answer, so the form stays open.
 * - Cursor's built-in `AskQuestion`, which `cursor-agent -p` rejects within
 *   milliseconds as "Questions skipped by the user" although nobody saw it.
 *   Nimbalyst shows it as a PromptForUserInput form instead and drops the
 *   rejection.
 * Either way the answer arrives through the no-live-waiter path, which resumes
 * the chat with it.
 */

export const CURSOR_QUESTION_RELEASE_TEXT = 'Nimbalyst is showing this to the user and keeps it open, but Cursor Agent'
  + ' stops waiting for a tool after 60 seconds. End your turn now without asking'
  + ' the question again in chat. The answer will arrive as the next user message.';

/** The widget and answer path every Cursor question is shown through. */
export const CURSOR_QUESTION_FORM_TOOL_NAME = 'mcp__nimbalyst__PromptForUserInput';

/** What a tool denied by the question hook tells the agent. */
export const CURSOR_ASK_QUESTION_PENDING_TEXT = 'Nimbalyst is showing your AskQuestion to the user, who has not'
  + ' answered yet; the "skipped" result was not their answer. End your turn now: do not'
  + ' assume answers or retry. The answers will arrive as the next user message.';

export const CURSOR_QUESTION_INSTRUCTIONS = [
  '## Asking the user (Cursor Agent in Nimbalyst)',
  '',
  'Ask questions with the Nimbalyst `PromptForUserInput` or `AskUserQuestion` tools. Do not use'
    + ' Cursor\'s built-in `AskQuestion` tool: this headless run cannot show it, so it returns'
    + ' "Questions skipped by the user" although the user never saw it. If you call it anyway,'
    + ' Nimbalyst shows the questions to the user and blocks your other tools; end your turn'
    + ' without assuming any answer. The answers arrive as the next user message.',
].join('\n');

export function isCursorQuestionRelease(result: unknown): boolean {
  const content = asRecord(asRecord(asRecord(result)?.success))?.content;
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    const text = asRecord(part)?.text;
    const value = typeof text === 'string' ? text : asRecord(text)?.text;
    return typeof value === 'string' && value.trim() === CURSOR_QUESTION_RELEASE_TEXT;
  });
}

/** The `call_id` of a record that starts a Cursor `AskQuestion`, else null. */
export function cursorAskQuestionStartId(record: Record<string, unknown>): string | null {
  if (record.type !== 'tool_call' || record.subtype !== 'started') return null;
  const toolCall = asRecord(record.tool_call);
  if (!asRecord(toolCall?.askQuestionToolCall)) return null;
  const id = record.call_id ?? toolCall?.toolCallId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * Cursor's `{title, questions: [{id, prompt, options: [{id, label}], allowMultiple}]}`
 * as PromptForUserInput fields. Question and option ids carry over unchanged,
 * so the answers name the ids the agent chose.
 */
export function cursorAskQuestionToForm(args: Record<string, unknown>): RequestUserInputArgs {
  const questions = Array.isArray(args.questions) ? args.questions : [];
  const fields: RequestUserInputField[] = [];
  questions.forEach((value, index) => {
    const question = asRecord(value);
    if (!question) return;
    const id = nonEmptyString(question.id) ?? `question-${index + 1}`;
    const label = nonEmptyString(question.prompt) ?? nonEmptyString(question.question) ?? `Question ${index + 1}`;
    const options = (Array.isArray(question.options) ? question.options : [])
      .map((option, optionIndex) => {
        const record = asRecord(option);
        const optionId = nonEmptyString(record?.id) ?? `option-${optionIndex + 1}`;
        return { id: optionId, label: nonEmptyString(record?.label) ?? optionId };
      });
    if (options.length === 0) {
      fields.push({ type: 'editText', id, label, format: 'plain', initialText: '', minLength: 1 });
    } else if (question.allowMultiple === true) {
      fields.push({
        type: 'multiSelect',
        id,
        label,
        items: options.map((option) => ({ id: option.id, title: option.label })),
      });
    } else {
      fields.push({ type: 'singleSelect', id, label, options, allowOther: true });
    }
  });
  return {
    title: nonEmptyString(args.title) ?? 'Cursor Agent has a question',
    fields,
    submitLabel: 'Send',
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
