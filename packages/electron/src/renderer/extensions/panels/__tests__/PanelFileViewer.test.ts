// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

// The viewer mounts the full editor; these tests cover only the path decisions.
vi.mock('../../../components/TabEditor/TabEditor', () => ({ TabEditor: () => null }));

const { panelFileViewerRefusal, resolvePanelFilePath } = await import('../PanelFileViewer');

describe('resolvePanelFilePath', () => {
  it('resolves a relative path against the workspace and leaves an absolute path alone', () => {
    expect(resolvePanelFilePath('reviews/a/review.md', '/repo/')).toBe('/repo/reviews/a/review.md');
    expect(resolvePanelFilePath('/repo/x.md', '/repo')).toBe('/repo/x.md');
  });

  it('collapses dot segments so a traversal cannot step out of a root it names', () => {
    expect(resolvePanelFilePath('../etc/a.md', '/repo')).toBe('/etc/a.md');
    expect(resolvePanelFilePath('/repo/./reviews/../a.md', '/repo')).toBe('/repo/a.md');
  });
});

describe('panelFileViewerRefusal', () => {
  const roots = ['/repo', '/attached'];

  it('shows markdown inside any workspace root', () => {
    expect(panelFileViewerRefusal('/repo/reviews/a/review.md', roots)).toBeNull();
    expect(panelFileViewerRefusal('/attached/notes.MD', roots)).toBeNull();
  });

  it('refuses files outside the workspace, including a sibling that shares a name prefix', () => {
    expect(panelFileViewerRefusal('/etc/passwd.md', roots)).toMatch(/outside the workspace/);
    expect(panelFileViewerRefusal('/repo-other/a.md', roots)).toMatch(/outside the workspace/);
    expect(panelFileViewerRefusal(resolvePanelFilePath('/repo/../etc/a.md', '/repo'), roots)).toMatch(/outside the workspace/);
  });

  it('refuses non-markdown files so a source file is not opened in the markdown editor', () => {
    expect(panelFileViewerRefusal('/repo/src/app.ts', roots)).toMatch(/markdown/);
  });
});
