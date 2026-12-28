import {
  SignedInboundGateway,
  type SignedInboundGatewayOptions,
  type VerifiedInboundEvent,
} from './gateway.js';
import {
  SingleActiveLeaseCoordinator,
  type AcquireAndRunResult,
  type LeaseExecutionContext,
} from './lease-coordinator.js';
import {
  AutomationSchedulerDaemon,
  type ScheduledJobInvocation,
  type SchedulerDaemonOptions,
} from './scheduler.js';
import { PLANE1, type RunTriggerSource } from './types.js';

export interface Plane1AutomationRuntimeOptions {
  readonly holderId: string;
  readonly leaseCoordinator: SingleActiveLeaseCoordinator;
  readonly leaseTtlMs?: number;
  readonly schedulerOptions: Omit<SchedulerDaemonOptions, 'onDispatch'>;
  readonly gatewayOptions?: Omit<SignedInboundGatewayOptions, 'onVerifiedEvent'>;
  readonly onExecuteScheduled: (
    invocation: ScheduledJobInvocation,
    leaseCtx: LeaseExecutionContext,
  ) => Promise<void> | void;
  readonly resolveWebhookJobId?: (event: VerifiedInboundEvent) => string;
  readonly onExecuteWebhook?: (
    event: VerifiedInboundEvent,
    leaseCtx: LeaseExecutionContext,
  ) => Promise<void> | void;
  readonly onLeaseOutcome?: (
    jobId: string,
    outcome: AcquireAndRunResult<void>,
  ) => void;
}

/**
 * Composes R3-01 (`AutomationSchedulerDaemon`), R3-02 (`SignedInboundGateway`),
 * and R3-03 (`SingleActiveLeaseCoordinator`) so every scheduled tick and every
 * verified webhook passes through single-active fencing & idempotency enforcement.
 */
export class Plane1AutomationRuntime {
  readonly scheduler: AutomationSchedulerDaemon;
  readonly gateway: SignedInboundGateway | null;
  readonly leaseCoordinator: SingleActiveLeaseCoordinator;
  private readonly holderId: string;

  constructor(options: Plane1AutomationRuntimeOptions) {
    this.holderId = options.holderId;
    this.leaseCoordinator = options.leaseCoordinator;

    this.scheduler = new AutomationSchedulerDaemon({
      ...options.schedulerOptions,
      onDispatch: async (invocation) => {
        const outcome = await this.leaseCoordinator.tryAcquireAndRun({
          plane: invocation.plane,
          jobId: invocation.jobId,
          idempotencyKey: invocation.idempotencyKey,
          holderId: this.holderId,
          triggerSource: invocation.triggerSource,
          ...(options.leaseTtlMs !== undefined
            ? { leaseTtlMs: options.leaseTtlMs }
            : {}),
          scheduledSlotIso: invocation.scheduledSlotIso,
          metadata: {
            coalescedCount: invocation.coalescedCount,
            scheduleKind: invocation.scheduleKind,
          },
          handler: async (leaseCtx) => {
            await options.onExecuteScheduled(invocation, leaseCtx);
          },
        });
        options.onLeaseOutcome?.(invocation.jobId, outcome);
      },
    });

    if (options.gatewayOptions) {
      this.gateway = new SignedInboundGateway({
        ...options.gatewayOptions,
        onVerifiedEvent: async (event) => {
          const jobId = options.resolveWebhookJobId
            ? options.resolveWebhookJobId(event)
            : `webhook:${event.eventKind}`;
          const triggerSource: RunTriggerSource =
            event.source === 'github' ? 'github_webhook' : 'alert_webhook';
          const outcome = await this.leaseCoordinator.tryAcquireAndRun({
            plane: event.plane,
            jobId,
            idempotencyKey: event.idempotencyKey,
            holderId: this.holderId,
            triggerSource,
            ...(options.leaseTtlMs !== undefined
              ? { leaseTtlMs: options.leaseTtlMs }
              : {}),
            metadata: {
              deliveryId: event.deliveryId,
              signedFingerprint: event.signedFingerprint,
              eventKind: event.eventKind,
              bodySha256: event.bodySha256,
            },
            handler: async (leaseCtx) => {
              if (options.onExecuteWebhook) {
                await options.onExecuteWebhook(event, leaseCtx);
              }
            },
          });
          options.onLeaseOutcome?.(jobId, outcome);
          if (
            (outcome.executed && outcome.outcome === 'succeeded') ||
            outcome.outcome === 'skipped_legacy_owner'
          ) {
            await this.leaseCoordinator.acknowledgeEvent({
              plane: PLANE1,
              jobId,
              eventId: event.idempotencyKey,
              actor: this.holderId,
            });
          }
        },
      });
    } else {
      this.gateway = null;
    }
  }

  async start(): Promise<void> {
    if (this.gateway) {
      await this.gateway.start();
    }
    await this.scheduler.start();
  }

  async stop(): Promise<void> {
    await this.scheduler.stop();
    if (this.gateway) {
      await this.gateway.stop();
    }
  }
}
