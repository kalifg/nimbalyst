import React, { useEffect, useId, useRef, useState } from 'react';
import { useTheme } from '../../../editor/context/ThemeContext';
import { renderMermaid } from '../../../editor/plugins/MermaidPlugin/mermaidRender';

interface RenderedDiagram {
  svg: string;
  bindFunctions?: (element: Element) => void;
}

// A message streams in chunk by chunk and react-markdown remounts blocks as
// siblings shift, so a remounted diagram would otherwise flash back to source
// while mermaid re-renders the same text.
const RENDER_CACHE_CAP = 50;
const renderCache = new Map<string, RenderedDiagram>();

function cacheRender(key: string, diagram: RenderedDiagram) {
  renderCache.delete(key);
  if (renderCache.size >= RENDER_CACHE_CAP) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) renderCache.delete(oldest);
  }
  renderCache.set(key, diagram);
}

// Mid-stream the fence is usually incomplete and fails to parse; waiting for
// the text to settle avoids a parse attempt per chunk.
const RENDER_DEBOUNCE_MS = 300;

function errorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  const e = err as { message?: string; str?: string } | null;
  return e?.message || e?.str || 'Failed to render diagram';
}

/**
 * Renders a ```mermaid fence as a diagram. `fallback` (the ordinary code block)
 * shows until the diagram is ready, and again with the parse error if the
 * source is not valid mermaid, so a broken or half-streamed diagram is never
 * worse than the code block it replaces.
 */
export const MermaidBlock: React.FC<{
  source: string;
  fallback: React.ReactNode;
  actions?: React.ReactNode;
}> = ({ source, fallback, actions }) => {
  const { isDark } = useTheme();
  const cacheKey = `${isDark ? 'dark' : 'light'}:${source}`;
  const elementId = `mermaid_transcript_${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const [diagram, setDiagram] = useState<RenderedDiagram | null>(
    () => renderCache.get(cacheKey) ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const cached = renderCache.get(cacheKey);
    if (cached) {
      setDiagram(cached);
      setError(null);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const rendered = await renderMermaid(`${elementId}_${Date.now()}`, source, isDark);
        if (cancelled) return;
        cacheRender(cacheKey, rendered);
        setDiagram(rendered);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setDiagram(null);
        setError(errorMessage(err));
      }
    }, RENDER_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [cacheKey, elementId, isDark, source]);

  useEffect(() => {
    if (diagram?.bindFunctions && containerRef.current) {
      diagram.bindFunctions(containerRef.current);
    }
  }, [diagram]);

  if (!diagram) {
    return (
      <>
        {fallback}
        {error && (
          <div
            className="mermaid-transcript-error text-xs text-[var(--nim-error)] mt-1"
            data-testid="mermaid-transcript-error"
          >
            Diagram error: {error}
          </div>
        )}
      </>
    );
  }

  return (
    <div
      className="mermaid-transcript-block code-block-container relative my-2 max-w-full overflow-x-auto rounded-md bg-[var(--nim-bg-tertiary)] p-3"
      data-testid="mermaid-transcript-block"
    >
      <div
        ref={containerRef}
        className="mermaid-transcript-render flex justify-center"
        dangerouslySetInnerHTML={{ __html: diagram.svg }}
      />
      {actions && <div className="absolute top-1 right-1 flex items-center gap-1">{actions}</div>}
    </div>
  );
};
