import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { INTERNAL_SELF_USE_NOTICE } from '@contracts/identity';
import {
  CONNECTED_CAPABILITY_CHANNELS,
  getAgentLifecycleService,
  resetAgentLifecycleService,
} from '@/domain/agents';
import {
  AUTH_STATUS_LABELS,
  CHANNEL_STATUS_LABELS,
  EXECUTION_MODE_LABELS,
  LIFECYCLE_LABELS,
  READINESS_LABELS,
  TEMPLATE_CATEGORY_LABELS,
  summarizeAdminStats,
} from '@features/administration';

const FORBIDDEN_INTERNAL_SLOT_REGEX =
  /\b(X8|F2|US-\d{3}|BOT-\d|G0[1-5]|C0[1-9]|SW\d{2})\b|#05/;

describe('Wave 2 Slot 1 · Administration UI Model & Commercial Copy Hygiene (Role X8)', () => {
  it('contains zero internal engineering slot codes in visible administration labels and notices', () => {
    const allLabels = [
      ...Object.values(LIFECYCLE_LABELS).map((v) => v.label),
      ...Object.values(AUTH_STATUS_LABELS).map((v) => v.label),
      ...Object.values(READINESS_LABELS).map((v) => v.label),
      ...Object.values(EXECUTION_MODE_LABELS),
      ...Object.values(CHANNEL_STATUS_LABELS).map((v) => v.label),
      ...Object.values(TEMPLATE_CATEGORY_LABELS),
      ...CONNECTED_CAPABILITY_CHANNELS.flatMap((c) => [
        c.displayName,
        c.categoryLabel,
        c.notice,
      ]),
    ];

    for (const label of allLabels) {
      expect(label).not.toMatch(FORBIDDEN_INTERNAL_SLOT_REGEX);
    }

    // Also verify AdminConsole.tsx contains zero internal slot codes in JSX text
    const consoleSource = fs.readFileSync(
      path.resolve(process.cwd(), 'features/administration/AdminConsole.tsx'),
      'utf8',
    );
    expect(consoleSource).not.toMatch(FORBIDDEN_INTERNAL_SLOT_REGEX);
  });

  it('enforces mandatory verbatim INTERNAL_SELF_USE_NOTICE and forbids silent auto-connecting across all channels', () => {
    const byos = CONNECTED_CAPABILITY_CHANNELS.find(
      (c) => c.channelId === 'byos_internal_self_use',
    );
    expect(byos).toBeDefined();
    expect(byos?.notice).toBe(INTERNAL_SELF_USE_NOTICE);
    expect(byos?.externalCustomerDeliveryAllowed).toBe(false);

    for (const ch of CONNECTED_CAPABILITY_CHANNELS) {
      expect(ch.autoConnectForbidden).toBe(true);
      expect(ch.silentFallbackForbidden).toBe(true);
      expect(ch.explicitReauthRequiredOnSwitch).toBe(true);
    }
  });

  it('computes accurate KPI summary stats over seeded workspace bots and enforces >= 96px mobile bottom clearance in CSS', async () => {
    const svc = resetAgentLifecycleService();
    const bots = await svc.listBots('tenant_synth_001');
    const stats = summarizeAdminStats(bots);

    expect(stats.totalBots).toBe(2);
    expect(stats.activeAuthorized).toBe(2);
    expect(stats.pendingAuth).toBe(0);
    expect(stats.pausedOrDeactivated).toBe(0);

    // Verify 390px mobile bottom clearance rule >= 96px in administration.module.css
    const css = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'features/administration/administration.module.css',
      ),
      'utf8',
    );
    const mobileClearanceMatch = /padding-bottom:\s*(\d+)px/.exec(
      css.slice(css.indexOf('@media (max-width: 650px)')),
    );
    expect(mobileClearanceMatch).not.toBeNull();
    expect(Number(mobileClearanceMatch![1])).toBeGreaterThanOrEqual(96);

    // Sanity check singleton returns same instance
    expect(getAgentLifecycleService()).toBe(svc);
  });
});
