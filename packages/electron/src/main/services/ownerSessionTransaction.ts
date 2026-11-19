import { AsyncLocalStorage } from 'node:async_hooks';
import type { OwnerAction } from '../mcp/ownerSessionRequests';
import type { HierarchyStatement } from './sessionHierarchy';

const approval = new AsyncLocalStorage<{ action: OwnerAction; id: string; check: HierarchyStatement }>();

export function withOwnerSessionCheck<T>(action: OwnerAction, id: string, check: HierarchyStatement, write: () => Promise<T>): Promise<T> {
  return approval.run({ action, id, check }, write);
}

/** The storage worker must check membership and activity in the transaction that changes the tree. */
export function ownerSessionChecks(action: OwnerAction, id: string): HierarchyStatement[] {
  const consent = approval.getStore();
  if (!consent) return [];
  if (action !== consent.action || id !== consent.id) throw new Error('Session action differs from the approved request');
  return [consent.check];
}
