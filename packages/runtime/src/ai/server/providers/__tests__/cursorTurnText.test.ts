// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { CursorTurnText } from '../cursorTurnText';

describe('CursorTurnText', () => {
  it('keeps the text after the last tool and the Auto route line', () => {
    const turn = new CursorTurnText();
    turn.push('> Auto routed to Grok 4.7\n\nI\'ll look through the diff.');
    turn.toolStarted();
    turn.push('Sorting the user-facing changes.');
    turn.toolStarted();
    turn.push('Committed the remaining work as d9f827bd5.');

    expect(turn.finish()).toBe(
      '> Auto routed to Grok 4.7\n\nCommitted the remaining work as d9f827bd5.',
    );
  });

  it('returns the only segment when the turn never called a tool', () => {
    const turn = new CursorTurnText();
    turn.push('Nothing to commit.');
    expect(turn.finish()).toBe('Nothing to commit.');
  });

  it('falls back to the last narration when the turn ends on a tool', () => {
    const turn = new CursorTurnText();
    turn.push('Checking git status.');
    turn.toolStarted();
    expect(turn.finish()).toBe('Checking git status.');
  });
});
