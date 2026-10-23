/**
 * Cursor stream-json flushes assistant text before every tool and again at
 * the end of the turn. The early flushes are the step narration ("I'll look
 * at the diff…"). The final message Cursor keeps is only the text after the
 * last tool. Joining the flushes produces the run-on blob that looks like
 * thinking that never finished.
 *
 * `> Auto routed to …` is Cursor's note about which model Auto picked. It
 * arrives in an early flush, so keep that one line with the answer.
 */
const AUTO_ROUTE_LINE = /^> Auto routed to .+$/m;

export class CursorTurnText {
  private segment = '';
  private prior = '';
  private route = '';

  push(text: string): void {
    this.segment += text;
  }

  /** A tool is starting, so the text buffered so far is not the answer. */
  toolStarted(): void {
    this.capture(this.segment);
    this.segment = '';
  }

  finish(): string {
    this.capture(this.segment);
    const body = (this.segment.trim() || this.prior).trim();
    if (!this.route) return body;
    if (!body || body.includes(this.route)) return body || this.route;
    return `${this.route}\n\n${body}`;
  }

  private capture(text: string): void {
    const route = text.match(AUTO_ROUTE_LINE)?.[0];
    if (route) this.route = route;
    const trimmed = text.trim();
    if (trimmed && trimmed !== route) this.prior = trimmed;
  }
}
