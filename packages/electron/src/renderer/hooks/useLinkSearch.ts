import { useEffect, useMemo, useState } from 'react';
import type { TrackerRecord } from '@nimbalyst/runtime/core/TrackerRecord';
import type { SessionMeta } from '../store/atoms/sessions';

const SEARCH_DEBOUNCE_MS = 150;

interface LinkSearchResults {
  'links:search-tracker-items': TrackerRecord;
  'links:search-sessions': SessionMeta;
}

export interface LinkSearchRequest {
  workspacePath: string | null | undefined;
  query: string;
  excludeIds: Iterable<string>;
  limit: number;
  /** Only search while the picker is open. */
  enabled: boolean;
}

/**
 * Candidates for a "link existing task / session" picker, searched by main
 * across every project the caller may access, newest first. Responses that
 * arrive after a newer query was issued are dropped.
 */
export function useLinkSearch<C extends keyof LinkSearchResults>(
  channel: C,
  { workspacePath, query, excludeIds, limit, enabled }: LinkSearchRequest,
): LinkSearchResults[C][] {
  const [results, setResults] = useState<LinkSearchResults[C][]>([]);
  const excludeKey = useMemo(() => JSON.stringify([...excludeIds].sort()), [excludeIds]);

  useEffect(() => {
    if (!enabled || !workspacePath) {
      setResults([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      window.electronAPI
        .invoke(channel, {
          workspacePath,
          query: query.trim(),
          excludeIds: JSON.parse(excludeKey) as string[],
          limit,
        })
        .then((res: { success?: boolean; data?: LinkSearchResults[C][] } | undefined) => {
          if (cancelled) return;
          setResults(res?.success && Array.isArray(res.data) ? res.data : []);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          console.error(`[useLinkSearch] ${channel} failed:`, err);
          setResults([]);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [channel, enabled, workspacePath, query, excludeKey, limit]);

  return results;
}
