import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as rtl from '@testing-library/react';
import { MarkdownRenderer } from '../MarkdownRenderer';

const { render, screen, waitFor } = rtl;

const { renderMermaid } = vi.hoisted(() => ({ renderMermaid: vi.fn() }));
vi.mock('../../../../editor/plugins/MermaidPlugin/mermaidRender', () => ({ renderMermaid }));

afterEach(() => renderMermaid.mockReset());

describe('MarkdownRenderer mermaid fences', () => {
  it('replaces the code block with the rendered diagram, keeping the source copyable', async () => {
    renderMermaid.mockResolvedValue({ svg: '<svg data-testid="diagram-svg"></svg>' });
    const source = 'flowchart TD\n  A["start"] --> B["end"]';
    render(<MarkdownRenderer content={`\`\`\`mermaid\n${source}\n\`\`\``} />);

    expect(await screen.findByTestId('diagram-svg')).toBeTruthy();
    expect(renderMermaid).toHaveBeenCalledWith(expect.any(String), source, false);
    expect(screen.getByTestId('code-block-copy-button')).toBeTruthy();
  });

  it('keeps the code block and shows the parse error when the diagram is invalid', async () => {
    renderMermaid.mockRejectedValue(new Error('Parse error on line 2'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<MarkdownRenderer content={'```mermaid\nflowchart TD\n  A -->> (\n```'} />);

    const error = await screen.findByTestId('mermaid-transcript-error');
    expect(error.textContent).toContain('Parse error on line 2');
    expect(screen.queryByTestId('mermaid-transcript-block')).toBeNull();
    expect(screen.getByTestId('code-block-copy-button')).toBeTruthy();
    consoleSpy.mockRestore();
  });

  it('does not render other fenced languages as diagrams', async () => {
    render(<MarkdownRenderer content={'```bash\necho hi\n```'} />);
    await waitFor(() => expect(screen.getByTestId('code-block-copy-button')).toBeTruthy());
    expect(renderMermaid).not.toHaveBeenCalled();
  });
});
