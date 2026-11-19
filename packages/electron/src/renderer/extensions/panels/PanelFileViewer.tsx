/**
 * Markdown file viewer for extension panels.
 *
 * Exposed to panels as `host.components.FileViewer`. It mounts the same editor
 * the agent panel opens for a markdown file, so a panel can show a file beside
 * its own content instead of leaving for the files view. The host binds the
 * workspace roots and the file-open path; the panel supplies only the path.
 */

import type { JSX } from 'react';
import React, { useEffect, useState } from 'react';
import { TabEditor } from '../../components/TabEditor/TabEditor';
import { isPathInWorkspace } from '../../../shared/pathUtils';

export interface PanelFileViewerHostProps {
  path: string;
  className?: string;
  workspacePath: string;
  getWorkspaceFolders: () => string[];
  onOpenFile: (path: string) => void;
}

const MARKDOWN_PATH = /\.(md|markdown)$/i;

type Loaded = { path: string; content: string } | { path: string; error: string };

/** Absolute form of the path with `.` and `..` segments collapsed, so a traversal cannot step out of a root it names. */
export function resolvePanelFilePath(path: string, workspacePath: string): string {
  const joined = path.startsWith('/') ? path : `${workspacePath.replace(/\/$/, '')}/${path}`;
  const segments: string[] = [];
  for (const segment of joined.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** Why the host will not render this path inline, or null when it will. */
export function panelFileViewerRefusal(absolutePath: string, workspaceFolders: string[]): string | null {
  if (!workspaceFolders.some((root) => isPathInWorkspace(absolutePath, root))) return 'This file is outside the workspace.';
  if (!MARKDOWN_PATH.test(absolutePath)) return 'Only markdown files can be shown here.';
  return null;
}

export function PanelFileViewer({
  path,
  className,
  workspacePath,
  getWorkspaceFolders,
  onOpenFile,
}: PanelFileViewerHostProps): JSX.Element {
  const absolutePath = resolvePanelFilePath(path, workspacePath);
  const refusal = panelFileViewerRefusal(absolutePath, getWorkspaceFolders());
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    if (refusal) return;
    let cancelled = false;
    setLoaded(null);
    window.electronAPI
      .readFileContent(absolutePath)
      .then((result) => {
        if (cancelled) return;
        setLoaded(
          result?.success
            ? { path: absolutePath, content: typeof result.content === 'string' ? result.content : '' }
            : { path: absolutePath, error: result?.error || 'Could not load this file.' },
        );
      })
      .catch((error) => {
        if (cancelled) return;
        console.error('[PanelFileViewer] Failed to load file:', error);
        setLoaded({ path: absolutePath, error: 'Could not load this file.' });
      });
    return () => {
      cancelled = true;
    };
  }, [absolutePath, refusal]);

  const message = refusal ?? (loaded && loaded.path === absolutePath && 'error' in loaded ? loaded.error : null);

  return (
    <div className={`panel-file-viewer flex flex-col min-h-0 h-full overflow-hidden ${className ?? ''}`} data-file-path={absolutePath}>
      {message ? (
        <div className="panel-file-viewer-message flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <p className="m-0 text-sm text-nim-muted">{message}</p>
          {!refusal?.startsWith('This file is outside') && (
            <button
              type="button"
              className="rounded border border-nim px-2 py-1 text-xs text-nim-muted hover:bg-nim-tertiary hover:text-nim"
              onClick={() => onOpenFile(absolutePath)}
            >
              Open in Editor
            </button>
          )}
        </div>
      ) : loaded && loaded.path === absolutePath && 'content' in loaded ? (
        <TabEditor
          key={absolutePath}
          filePath={absolutePath}
          fileName={absolutePath.split('/').pop() || absolutePath}
          initialContent={loaded.content}
          isActive
          workspaceId={workspacePath}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center text-sm text-nim-faint">Loading...</div>
      )}
    </div>
  );
}
