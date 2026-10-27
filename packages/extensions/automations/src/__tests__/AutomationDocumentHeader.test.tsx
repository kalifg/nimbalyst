import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AutomationDocumentHeader } from '../components/AutomationDocumentHeader';
import { parseAutomationStatus } from '../frontmatter/parser';

afterEach(() => {
  cleanup();
  delete (window as any).electronAPI;
});

it('persists the Cursor provider when selecting a Cursor model', async () => {
  const model = 'cursor-agent:claude-sonnet-5-5-high';
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    aiGetModels: vi.fn().mockResolvedValue({ success: true, grouped: {
      'cursor-agent': [{ id: model, name: 'Sonnet 5.5 High' }],
    }}),
  }});
  const content = `---
automationStatus:
  id: cursor-scout
  title: Scout
  enabled: false
  schedule:
    type: daily
    time: "09:00"
  output:
    mode: new-file
    location: reports/
  runCount: 0
---
Run the scout.
`;
  const onContentChange = vi.fn();
  render(<AutomationDocumentHeader filePath="scout.md" fileName="scout.md"
    getContent={() => content} contentVersion={0} onContentChange={onContentChange} />);
  const option = await screen.findByRole('option', { name: 'Sonnet 5.5 High' });
  fireEvent.change(option.closest('select')!, { target: { value: model } });
  expect(parseAutomationStatus(onContentChange.mock.calls[0][0])).toMatchObject({
    provider: 'cursor-agent', model, enabled: false,
    schedule: { type: 'daily', time: '09:00' },
  });
});
