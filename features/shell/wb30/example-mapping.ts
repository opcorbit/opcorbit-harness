// SPDX-License-Identifier: Apache-2.0

import type { NavChatData, NavCount, NavData, NavHomeData } from './types';

type WorkspaceThread = {
  readonly conversationId: string;
  readonly botId: string;
  readonly title: string;
  readonly updatedAt: string;
};

type ThreadIndex = {
  readonly projectId: string;
  readonly threads: readonly WorkspaceThread[];
};

/** The host supplies a time-zone aware grouping function and authorized index. */
export function mapWorkspaceThreads(
  index: NavData<ThreadIndex>,
  bucketFor: (updatedAt: string) => { readonly id: string; readonly label: string },
): NavChatData['recent'] {
  if (index.status !== 'ready') return index;
  const groups = new Map<string, {
    id: string;
    label: string;
    items: Array<{
      id: string;
      label: string;
      scope: { botId: string; projectId: string; conversationId: string };
    }>;
  }>();
  for (const thread of [...index.value.threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const bucket = bucketFor(thread.updatedAt);
    let group = groups.get(bucket.id);
    if (!group) {
      group = { ...bucket, items: [] };
      groups.set(bucket.id, group);
    }
    group.items.push({
      id: thread.conversationId,
      label: thread.title,
      scope: {
        botId: thread.botId,
        projectId: index.value.projectId,
        conversationId: thread.conversationId,
      },
    });
  }
  return { status: 'ready', value: [...groups.values()] };
}

/** Each count source is independent. Supply inbox unread and tasks due today. */
export function mapHomeCounts(
  unreadInbox: NavData<number>,
  dueToday: NavData<number>,
): NavHomeData {
  function count(data: NavData<number>, label: string): NavData<NavCount> {
    return data.status === 'ready'
      ? { status: 'ready', value: { value: data.value, label } }
      : data;
  }
  return { inbox: count(unreadInbox, '未读'), tasks: count(dueToday, '今日到期') };
}
