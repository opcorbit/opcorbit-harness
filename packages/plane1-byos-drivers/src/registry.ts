import { addAbortListener } from 'node:events';
import { basename, delimiter, isAbsolute, sep } from 'node:path';
import {
  DriverCircuitBreaker,
  assertExplicitFallbackNotice,
  classifyContractFailure,
  type DriverCircuitBreakerOptions,
} from './circuit-breaker';
import {
  AgyByosDriver,
  type AgyDriverOptions,
} from './drivers/agy-driver';
import {
  CodexByosDriver,
  type CodexDriverOptions,
} from './drivers/codex-driver';
import {
  GrokByosDriver,
  type GrokDriverOptions,
} from './drivers/grok-driver';
import { ByosDriverError, isByosDriverError } from './errors';
import {
  DefaultProcessGroupController,
  assertNoNulBytes,
  assertSessionFenceActive,
  pendingGroupExits,
  probeBinaryVersion,
  validatedAbortSignal,
} from './process-runner';
import { assertCliVersionSupported } from './semver-pin';
import type {
  AbortTurnResult,
  BucketConcurrencyLock,
  ByosDriver,
  ByosDriverId,
  ByosResumeTurnRequest,
  ByosStreamEvent,
  ByosTurnRequest,
  CircuitBreakerFallbackDecision,
  DriverCapabilities,
  DriverCircuitSnapshot,
  DriverHealthCheckResult,
  ProbeCapabilitiesOptions,
  ProcessGroupController,
  SessionFence,
} from './types';

const defaultDriverBinaries = new WeakMap<ByosDriver, string>();

export interface ByosDriverRegistryOptions {
  readonly circuitBreaker?: DriverCircuitBreaker;
  readonly circuitBreakerOptions?: DriverCircuitBreakerOptions;
  readonly processGroupController?: ProcessGroupController;
  readonly defaultSessionFence?: SessionFence;
  readonly bucketLock?: BucketConcurrencyLock;
}

export type RegistryTurnOutcome =
  | {
      readonly outcome: 'completed';
      readonly driverId: ByosDriverId;
      readonly events: readonly ByosStreamEvent[];
      readonly terminalEvent: Extract<ByosStreamEvent, { type: 'turn_completed' }>;
      readonly fallbackTriggered: false;
    }
  | {
      readonly outcome: 'circuit_open_fallback_required';
      readonly driverId: ByosDriverId;
      readonly events: readonly ByosStreamEvent[];
      readonly error: ByosDriverError;
      readonly fallbackTriggered: true;
      readonly fallbackDecision: CircuitBreakerFallbackDecision;
      readonly fallbackReason: string;
      readonly explicitDowngradeNotice: string;
    }
  | {
      readonly outcome: 'failed';
      readonly driverId: ByosDriverId;
      readonly events: readonly ByosStreamEvent[];
      readonly error: ByosDriverError;
      readonly fallbackTriggered: false;
    };

/**
 * Unified Registry managing Plane 1 BYOS Drivers (`agy`, `codex`, `grok`),
 * wiring `DriverCircuitBreaker`, `SessionFence`, `ProcessGroupController`,
 * and `BucketConcurrencyLock` without silent downgrade.
 */
export class ByosDriverRegistry {
  private readonly activeTurns = new Map<string, {
    controller: AbortController;
    cancel: (reason: string) => Promise<AbortTurnResult>;
  }>();
  private readonly drivers = new Map<ByosDriverId, ByosDriver>();
  private readonly circuitBreaker: DriverCircuitBreaker;
  private readonly processGroupController: ProcessGroupController;
  private readonly defaultSessionFence?: SessionFence;
  private readonly bucketLock?: BucketConcurrencyLock;

  constructor(options?: ByosDriverRegistryOptions) {
    this.circuitBreaker =
      options?.circuitBreaker ??
      new DriverCircuitBreaker(options?.circuitBreakerOptions);
    this.processGroupController =
      options?.processGroupController ?? new DefaultProcessGroupController();
    this.defaultSessionFence = options?.defaultSessionFence;
    this.bucketLock = options?.bucketLock;
  }

  register(driver: ByosDriver): this {
    this.drivers.set(driver.driverId, driver);
    return this;
  }

  has(driverId: ByosDriverId): boolean {
    return this.drivers.has(driverId);
  }

  get(driverId: ByosDriverId): ByosDriver {
    const driver = this.drivers.get(driverId);
    if (!driver) {
      throw new ByosDriverError(
        'ERR_DRIVER_NOT_REGISTERED',
        `BYOS driver "${driverId}" is not registered in ByosDriverRegistry`,
        { driverId, httpStatus: 404 },
      );
    }
    return driver;
  }

  list(): readonly ByosDriverId[] {
    return Array.from(this.drivers.keys());
  }

  getCircuitBreaker(): DriverCircuitBreaker {
    return this.circuitBreaker;
  }

  getCircuitState(driverId: ByosDriverId): DriverCircuitSnapshot {
    return this.circuitBreaker.getSnapshot(driverId);
  }

  async probeCapabilities(
    driverId: ByosDriverId,
    options?: ProbeCapabilitiesOptions,
  ): Promise<DriverCapabilities> {
    return this.get(driverId).probeCapabilities(options);
  }

  async probeAllCapabilities(
    options?: ProbeCapabilitiesOptions,
  ): Promise<Partial<Record<ByosDriverId, DriverCapabilities>>> {
    const results: Partial<Record<ByosDriverId, DriverCapabilities>> = {};
    const entries = Array.from(this.drivers.entries());
    await Promise.all(
      entries.map(async ([id, driver]) => {
        results[id] = await driver.probeCapabilities(options);
      }),
    );
    return results;
  }

  async healthCheck(
    driverId: ByosDriverId,
    options?: ProbeCapabilitiesOptions,
  ): Promise<DriverHealthCheckResult> {
    const driver = this.get(driverId);
    const { abortSignal, ...probeOptions } = options ?? {};
    const raw = await driver.healthCheck({
      ...probeOptions, abortSignal: validatedAbortSignal(abortSignal, driverId),
    });
    if (raw.versionRaw && !raw.versionSupported) {
      this.circuitBreaker.recordFailure(driverId, {
        failureKind: 'unsupported_cli_version',
        errorCode: 'ERR_CLI_VERSION_UNSUPPORTED',
        detail: `detected=${raw.versionRaw}`,
      });
    }
    const circuit = this.circuitBreaker.getSnapshot(driverId);
    const healthy = raw.healthy && circuit.state !== 'open';
    return {
      ...raw,
      healthy,
      circuitState: circuit.state,
      errorCode:
        circuit.state === 'open'
          ? 'ERR_CIRCUIT_BREAKER_OPEN'
          : raw.errorCode,
      message:
        circuit.state === 'open' && circuit.lastFallbackDecision
          ? circuit.lastFallbackDecision.explicitDowngradeNotice
          : raw.message,
    };
  }

  async healthCheckAll(
    options?: ProbeCapabilitiesOptions,
  ): Promise<Partial<Record<ByosDriverId, DriverHealthCheckResult>>> {
    const results: Partial<Record<ByosDriverId, DriverHealthCheckResult>> = {};
    const entries = Array.from(this.drivers.entries());
    await Promise.all(
      entries.map(async ([id]) => {
        results[id] = await this.healthCheck(id, options);
      }),
    );
    return results;
  }

  runTurn(
    driverId: ByosDriverId,
    request: ByosTurnRequest,
  ): AsyncIterable<ByosStreamEvent> {
    return this.executeWithCircuitBreaker(driverId, request, undefined);
  }

  resumeTurn(
    driverId: ByosDriverId,
    request: ByosResumeTurnRequest,
  ): AsyncIterable<ByosStreamEvent> {
    return this.executeWithCircuitBreaker(driverId, request, request.sessionId);
  }

  /**
   * Executes a turn and collects events into a discriminated outcome that surfaces
   * explicit `fallbackReason` and `explicitDowngradeNotice` whenever the circuit
   * breaker opens (never silently downgrading to another driver or model).
   */
  async runTurnWithFallbackDecision(
    driverId: ByosDriverId,
    request: ByosTurnRequest,
  ): Promise<RegistryTurnOutcome> {
    return this.collectOutcome(driverId, this.runTurn(driverId, request));
  }

  async resumeTurnWithFallbackDecision(
    driverId: ByosDriverId,
    request: ByosResumeTurnRequest,
  ): Promise<RegistryTurnOutcome> {
    return this.collectOutcome(driverId, this.resumeTurn(driverId, request));
  }

  async abortTurn(
    driverId: ByosDriverId,
    runId: string,
    reason = 'caller_requested_abort',
  ): Promise<AbortTurnResult> {
    const turn = this.activeTurns.get(`${driverId}:${runId}`);
    return turn ? turn.cancel(reason) : this.get(driverId).abortTurn(runId, reason);
  }

  async abortAll(reason = 'registry_abort_all'): Promise<void> {
    let hasFirstError = false;
    let firstError: unknown;
    const captureFirstError = (error: unknown) => {
      if (!hasFirstError) {
        hasFirstError = true;
        firstError = error;
      }
    };
    // Queue sync throws alongside already-rejected cancellation promises.
    const invokeSafely = (start: () => Promise<unknown> | undefined): Promise<unknown> => {
      try {
        return Promise.resolve(start());
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const tasks = [
      ...Array.from(this.activeTurns.values(), (turn) => () => turn.cancel(reason)),
      () => this.processGroupController.terminateAll?.(reason),
    ];
    await Promise.allSettled(tasks.map((start) => invokeSafely(start).catch(captureFirstError)));
    if (hasFirstError) throw firstError;
  }

  private async collectOutcome(
    driverId: ByosDriverId,
    stream: AsyncIterable<ByosStreamEvent>,
  ): Promise<RegistryTurnOutcome> {
    const events: ByosStreamEvent[] = [];
    let terminalEvent:
      | Extract<ByosStreamEvent, { type: 'turn_completed' }>
      | undefined;

    try {
      for await (const event of stream) {
        events.push(event);
        if (event.type === 'turn_completed') {
          terminalEvent = event;
        }
      }
      if (!terminalEvent) {
        const incompleteErr = new ByosDriverError(
          'ERR_PROTOCOL_INCOMPLETE_STREAM',
          `Driver "${driverId}" ended stream without turn_completed`,
          { driverId, httpStatus: 502 },
        );
        return {
          outcome: 'failed',
          driverId,
          events,
          error: incompleteErr,
          fallbackTriggered: false,
        };
      }
      return {
        outcome: 'completed',
        driverId,
        events,
        terminalEvent,
        fallbackTriggered: false,
      };
    } catch (err) {
      const driverErr = isByosDriverError(err)
        ? err
        : new ByosDriverError(
            'ERR_PROCESS_NON_ZERO_EXIT',
            err instanceof Error ? err.message : String(err),
            { driverId, httpStatus: 502, cause: err },
          );
      if (driverErr.fallbackDecision) {
        assertExplicitFallbackNotice(driverErr.fallbackDecision);
        return {
          outcome: 'circuit_open_fallback_required',
          driverId,
          events,
          error: driverErr,
          fallbackTriggered: true,
          fallbackDecision: driverErr.fallbackDecision,
          fallbackReason: driverErr.fallbackDecision.fallbackReason,
          explicitDowngradeNotice:
            driverErr.fallbackDecision.explicitDowngradeNotice,
        };
      }
      return {
        outcome: 'failed',
        driverId,
        events,
        error: driverErr,
        fallbackTriggered: false,
      };
    }
  }

  private assertCircuitAllowsExecution(driverId: ByosDriverId, generation?: symbol) {
    const gate = this.circuitBreaker.canExecute(driverId, generation);
    if (!gate.allowed) {
      assertExplicitFallbackNotice(gate.decision);
      throw new ByosDriverError(
        'ERR_CIRCUIT_BREAKER_OPEN',
        gate.decision.explicitDowngradeNotice,
        {
          driverId,
          httpStatus: 503,
          fallbackDecision: gate.decision,
          details: {
            fallbackReason: gate.decision.fallbackReason,
            explicitDowngradeNotice: gate.decision.explicitDowngradeNotice,
            fallbackTarget: gate.decision.fallbackTarget,
            silentDowngradeForbidden: true,
          },
        },
      );
    }
    return gate;
  }

  private async verifyDefaultDriverVersion(
    driver: ByosDriver,
    binaryPath: string,
    request: ByosTurnRequest,
  ): Promise<void> {
    const { driverId } = driver;
    const assertTurnActive = () => {
      assertSessionFenceActive(driverId, request.sessionFence);
      if (request.abortSignal?.aborted) {
        throw new ByosDriverError(
          'ERR_PROCESS_ABORTED',
          `Execution aborted before spawning "${driverId}"`,
          { driverId },
        );
      }
    };
    assertTurnActive();

    let probePath = binaryPath;
    let sourceEnv = request.sourceEnv ?? process.env;
    if (request.cwd !== undefined && request.cwd !== process.cwd()) {
      assertNoNulBytes(request.cwd, 'cwd', driverId);
      const cwd = isAbsolute(request.cwd)
        ? request.cwd
        : `${process.cwd()}${sep}${request.cwd}`;
      // The version prober runs from the parent cwd. Keep relative executable
      // and PATH lookups anchored to the directory the turn will run in.
      if (!isAbsolute(binaryPath) && basename(binaryPath) !== binaryPath) {
        probePath = `${cwd}${sep}${binaryPath}`;
      }
      if (sourceEnv.PATH !== undefined) {
        sourceEnv = {
          ...sourceEnv,
          PATH: sourceEnv.PATH.split(delimiter)
            .map((directory) => isAbsolute(directory) ? directory : `${cwd}${sep}${directory}`)
            .join(delimiter),
        };
      }
    }

    const probe = await probeBinaryVersion({
      driverId, binaryPath: probePath, sourceEnv, abortSignal: request.abortSignal,
    });
    assertTurnActive();
    if (!probe.available) {
      throw new ByosDriverError(
        'ERR_CLI_BINARY_UNAVAILABLE',
        `Unable to verify "${driverId}" CLI version: ${probe.errorMessage ?? 'binary unavailable'}`,
        { driverId },
      );
    }
    assertCliVersionSupported(
      driverId,
      probe.stdout.trim() || probe.stderr.trim(),
      driver.versionSpec,
    );
  }

  private async *executeWithCircuitBreaker(
    driverId: ByosDriverId,
    request: ByosTurnRequest,
    resumeSessionId: string | undefined,
  ): AsyncGenerator<ByosStreamEvent> {
    const driver = this.get(driverId);
    const { runId, abortSignal: callerSignal, ...requestOptions } = request;
    const turnKey = `${driverId}:${runId}`;
    if (this.activeTurns.has(turnKey)) {
      throw new ByosDriverError('ERR_RUN_ALREADY_ACTIVE', `Turn "${turnKey}" is already active`, {
        driverId, httpStatus: 409,
      });
    }
    const caller = validatedAbortSignal(callerSignal, driverId);
    const controller = new AbortController();
    const effectiveSignal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
    const { generation } = this.assertCircuitAllowsExecution(driverId);
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    let cancellation: Promise<AbortTurnResult> | undefined;
    let released = false;
    const finishRelease = () => {
      subscription?.[Symbol.dispose]();
      if (this.activeTurns.get(turnKey)?.controller !== controller) return;
      this.activeTurns.delete(turnKey);
      this.circuitBreaker.releaseHalfOpenProbe(driverId, generation);
    };
    const releaseExecution = () => {
      if (released) return;
      released = true;
      const pending: Promise<void>[] = [];
      for (const signal of new Set([effectiveSignal, controller.signal])) {
        const entries = pendingGroupExits.get(signal);
        if (!entries) continue;
        pendingGroupExits.delete(signal);
        for (const entry of entries) {
          if (!entry.isGone()) pending.push(entry.waitUntilGone());
        }
      }
      if (!pending.length) return finishRelease();
      void Promise.all(pending).then(finishRelease).catch(() => {});
    };

    // A consumer can stop pulling at any yield. Cancellation must settle its
    // own lease without waiting for the iterator to resume or call return().
    const cancel = (reason: string): Promise<AbortTurnResult> => {
      if (cancellation) return cancellation;
      cancellation = driver.abortTurn(runId, reason).then((result) => {
        return result.aborted ? result : {
          driverId, runId, aborted: true, reason, abortedAt: new Date().toISOString(),
        };
      }).finally(releaseExecution);
      controller.abort(reason); // Also interrupts a pending version or resume probe.
      return cancellation;
    };
    this.activeTurns.set(turnKey, { controller, cancel });
    let executionStarted = false;
    try {
      if (caller?.aborted) {
        controller.abort(caller.reason);
      } else if (caller) {
        subscription = addAbortListener(caller, () => {
          void cancel('abort_signal').catch(() => {});
        });
      }

      const binaryPath = defaultDriverBinaries.get(driver);
      const enrichedRequest: ByosTurnRequest = {
        ...requestOptions,
        runId,
        abortSignal: effectiveSignal,
        sourceEnv: binaryPath === undefined
          ? requestOptions.sourceEnv
          : { ...(requestOptions.sourceEnv ?? process.env) },
        processGroupController:
          requestOptions.processGroupController ?? this.processGroupController,
        sessionFence: requestOptions.sessionFence ?? this.defaultSessionFence,
        bucketLock: requestOptions.bucketLock ?? this.bucketLock,
      };

      executionStarted = true;
      let completedCleanly = false;
      if (binaryPath !== undefined) {
        // Reject Grok overrides before even the version probe can spawn.
        if (driver instanceof GrokByosDriver) driver.validateTurnOptions(enrichedRequest, resumeSessionId);
        await this.verifyDefaultDriverVersion(driver, binaryPath, enrichedRequest);
        this.assertCircuitAllowsExecution(driverId, generation);
      }
      const stream =
        resumeSessionId !== undefined
          ? driver.resumeTurn({
              ...enrichedRequest,
              sessionId: resumeSessionId,
            })
          : driver.runTurn(enrichedRequest);

      for await (const event of stream) {
        if (event.type === 'turn_completed') {
          completedCleanly = true;
        }
        yield event;
      }
      if (!released && completedCleanly && this.circuitBreaker.isCurrentExecution(driverId, generation)) {
        this.circuitBreaker.recordSuccess(driverId);
      }
    } catch (err) {
      if (!executionStarted || released) throw err;
      const classified = classifyContractFailure(err);
      if (
        this.circuitBreaker.isCurrentExecution(driverId, generation) &&
        classified.isContractFailure &&
        classified.failureKind &&
        classified.errorCode
      ) {
        const record = this.circuitBreaker.recordFailure(driverId, {
          failureKind: classified.failureKind,
          errorCode: classified.errorCode,
          detail: err instanceof Error ? err.message : String(err),
        });
        if (record.tripped && record.fallbackDecision) {
          assertExplicitFallbackNotice(record.fallbackDecision);
          throw new ByosDriverError(
            classified.errorCode,
            err instanceof Error ? err.message : String(err),
            {
              driverId,
              httpStatus: isByosDriverError(err) ? err.httpStatus : 503,
              fallbackDecision: record.fallbackDecision,
              details: {
                ...(isByosDriverError(err) ? err.details : {}),
                circuitTripped: true,
                fallbackReason: record.fallbackDecision.fallbackReason,
                explicitDowngradeNotice:
                  record.fallbackDecision.explicitDowngradeNotice,
                fallbackTarget: record.fallbackDecision.fallbackTarget,
                silentDowngradeForbidden: true,
              },
              cause: err,
            },
          );
        }
      }
      throw err;
    } finally {
      // A pending next() can observe the abort error before the process has exited.
      if (cancellation) {
        await cancellation.catch(() => {});
      } else {
        // A normal protocol failure must not race the next turn using the same runId.
        for (const entry of pendingGroupExits.get(effectiveSignal) ?? []) {
          if (entry.defaultCleanup && !entry.isGone()) await entry.defaultCleanup;
        }
      }
      releaseExecution();
    }
  }
}

export interface CreateDefaultRegistryOptions extends ByosDriverRegistryOptions {
  readonly agy?: AgyDriverOptions;
  readonly codex?: CodexDriverOptions;
  readonly grok?: GrokDriverOptions;
}

export function createDefaultByosDriverRegistry(
  options?: CreateDefaultRegistryOptions,
): ByosDriverRegistry {
  const processGroupController =
    options?.processGroupController ?? new DefaultProcessGroupController();

  const registry = new ByosDriverRegistry({
    ...options,
    processGroupController,
  });

  const agy = new AgyByosDriver({
    processGroupController,
    bucketLock: options?.bucketLock,
    ...options?.agy,
  });
  const codex = new CodexByosDriver({
    processGroupController,
    ...options?.codex,
  });
  const grok = new GrokByosDriver({
    processGroupController,
    ...options?.grok,
  });
  defaultDriverBinaries.set(agy, options?.agy?.binaryPath ?? agy.driverId);
  defaultDriverBinaries.set(codex, options?.codex?.binaryPath ?? codex.driverId);
  defaultDriverBinaries.set(grok, options?.grok?.binaryPath ?? grok.driverId);

  return registry.register(agy).register(codex).register(grok);
}
