import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyPeerResolvedRefresh,
  clearInboxOnRevocation,
  createInitialInboxState,
  filterInboxItems,
  markInboxItemReadOnly,
  type InboxProjectionState,
} from '../../../features/inbox/model';

const blindReviewId = 'inb_alpha_blind_review';
const firstReadAt = '2026-12-27T10:00:00.000Z';
const refreshAt = '2026-12-27T10:05:00.000Z';
const retryAt = '2026-12-27T10:10:00.000Z';

function blindReview(state: InboxProjectionState) {
  const item = state.items.find(({ itemId }) => itemId === blindReviewId);
  if (!item) throw new Error('Expected the authorized synthetic blind review');
  return item;
}

function otherItems(state: InboxProjectionState) {
  return state.items.filter(({ itemId }) => itemId !== blindReviewId);
}

describe('R4E · US-002 inbox peer completion', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(refreshAt);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('projects peer completion after a local read without changing its receipt or pending count', () => {
    const initial = createInitialInboxState();
    const read = markInboxItemReadOnly(initial, blindReviewId, firstReadAt);

    expect(blindReview(read)).toEqual({
      ...blindReview(initial),
      read: true,
      readAt: firstReadAt,
    });
    expect(blindReview(read).approvalState).toBe('pending_decision');

    const synced = applyPeerResolvedRefresh(read);

    expect(blindReview(synced)).toMatchObject({
      approvalState: 'completed_by_peer',
      read: true,
      readAt: firstReadAt,
    });
    expect(blindReview(synced).summary).toContain(blindReview(read).summary);
    expect(blindReview(synced).summary).not.toBe(blindReview(read).summary);
    expect(filterInboxItems(synced.items, 'all_pending')).toEqual(
      filterInboxItems(read.items, 'all_pending'),
    );
    expect(filterInboxItems(synced.items, 'read')).toContain(blindReview(synced));
    expect(otherItems(synced)).toEqual(otherItems(initial));
  });

  it('keeps the first read timestamp when the same item is marked again', () => {
    const initial = createInitialInboxState();
    const first = markInboxItemReadOnly(initial, blindReviewId, firstReadAt);
    const repeated = markInboxItemReadOnly(first, blindReviewId, retryAt);

    expect(repeated).toEqual(first);
    expect(blindReview(repeated).readAt).toBe(firstReadAt);
    expect(blindReview(repeated).approvalState).toBe('pending_decision');
    expect(otherItems(repeated)).toEqual(otherItems(initial));
  });

  it('syncs an unread blind review into the read filter and decrements only its pending counts', () => {
    const initial = createInitialInboxState();
    const synced = applyPeerResolvedRefresh(initial);

    expect(blindReview(synced)).toMatchObject({
      approvalState: 'completed_by_peer',
      read: true,
      readAt: refreshAt,
    });
    expect(filterInboxItems(synced.items, 'all_pending')).toEqual(
      otherItems(initial).filter(({ read }) => !read),
    );
    expect(filterInboxItems(synced.items, 'approval')).toHaveLength(
      filterInboxItems(initial.items, 'approval').length - 1,
    );
    expect(filterInboxItems(synced.items, 'risk_revoke')).toEqual(
      filterInboxItems(initial.items, 'risk_revoke'),
    );
    expect(filterInboxItems(synced.items, 'read')).toContain(blindReview(synced));
    expect(otherItems(synced)).toEqual(otherItems(initial));
  });

  it('keeps the result stable across repeated refreshes and reads after peer completion', () => {
    const synced = applyPeerResolvedRefresh(createInitialInboxState());
    vi.setSystemTime(retryAt);

    expect(applyPeerResolvedRefresh(synced)).toEqual(synced);
    expect(markInboxItemReadOnly(synced, blindReviewId, retryAt)).toEqual(synced);
  });

  it('does not select another pending item when the authorized target is absent', () => {
    const initial = createInitialInboxState();
    const withoutTarget = { ...initial, items: otherItems(initial) };

    expect(applyPeerResolvedRefresh(withoutTarget).items).toEqual(withoutTarget.items);
    expect(markInboxItemReadOnly(withoutTarget, blindReviewId, firstReadAt)).toEqual(
      withoutTarget,
    );
  });

  it('keeps a revoked projection cleared across refresh and read attempts', () => {
    const initial = createInitialInboxState();
    const revoked = clearInboxOnRevocation(applyPeerResolvedRefresh(initial));
    const attempted = markInboxItemReadOnly(
      applyPeerResolvedRefresh(revoked),
      blindReviewId,
      retryAt,
    );

    expect(attempted).toEqual(revoked);
    expect(attempted).toMatchObject({
      revokedCleared: true,
      items: [],
      lastSyncNotice: null,
      controlEpoch: initial.controlEpoch + 1,
    });
    expect(filterInboxItems(attempted.items, 'all_pending')).toHaveLength(0);
    expect(filterInboxItems(attempted.items, 'read')).toHaveLength(0);
  });
});
