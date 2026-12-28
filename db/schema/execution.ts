import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { tenants, users } from './identity';

export const commandIdempotency = pgTable(
  'command_idempotency',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    actorId: text('actor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    operationId: text('operation_id').notNull(),
    scope: text('scope').notNull(),
    intent: text('intent').notNull(),
    paramsHash: text('params_hash').notNull(),
    ifMatchVersion: integer('if_match_version').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseSnapshot: jsonb('response_snapshot')
      .$type<Record<string, unknown>>()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('command_idempotency_tenant_key_uidx').on(
      table.tenantId,
      table.actorId,
      table.scope,
      table.idempotencyKey,
    ),
    uniqueIndex('command_idempotency_operation_uidx').on(table.operationId),
  ],
);

export const workGraphs = pgTable(
  'work_graphs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    projectId: text('project_id').notNull(),
    workRev: integer('work_rev').notNull().default(1),
    planRev: integer('plan_rev').notNull().default(1),
    graphRev: integer('graph_rev').notNull().default(1),
    maxActiveSlots: integer('max_active_slots').notNull().default(1),
    allowRecursion: boolean('allow_recursion').notNull().default(false),
    totalBudgetCapCents: integer('total_budget_cap_cents').notNull().default(0),
    status: text('status').notNull().default('planning'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('work_graphs_tenant_project_idx').on(table.tenantId, table.projectId),
    check('work_graphs_s1_single_slot_chk', sql`${table.maxActiveSlots} = 1`),
    check(
      'work_graphs_no_recursion_chk',
      sql`${table.allowRecursion} = false`,
    ),
  ],
);

export const workNodes = pgTable(
  'work_nodes',
  {
    id: text('id').primaryKey(),
    workGraphId: text('work_graph_id')
      .notNull()
      .references(() => workGraphs.id, { onDelete: 'restrict' }),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    nodeKey: text('node_key').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    dependsOnNodeKeys: jsonb('depends_on_node_keys')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    requiredForClosure: boolean('required_for_closure').notNull().default(true),
    budgetCapCents: integer('budget_cap_cents').notNull().default(0),
    status: text('status').notNull().default('not_dispatched'),
    executionId: text('execution_id'),
    nodeRev: integer('node_rev').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('work_nodes_graph_key_uidx').on(
      table.workGraphId,
      table.nodeKey,
    ),
    index('work_nodes_tenant_status_idx').on(table.tenantId, table.status),
  ],
);

export const runLeases = pgTable(
  'run_leases',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    workGraphId: text('work_graph_id')
      .notNull()
      .references(() => workGraphs.id, { onDelete: 'restrict' }),
    workNodeId: text('work_node_id')
      .notNull()
      .references(() => workNodes.id, { onDelete: 'restrict' }),
    executionId: text('execution_id').notNull(),
    fence: bigint('fence', { mode: 'number' }).notNull(),
    attempt: integer('attempt').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
    recoveryId: text('recovery_id').notNull(),
    workerPid: integer('worker_pid').notNull(),
    acquiredAt: timestamp('acquired_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('run_leases_execution_uidx').on(table.executionId),
    uniqueIndex('run_leases_recovery_fence_uidx').on(
      table.workNodeId,
      table.recoveryId,
      table.fence,
    ),
    index('run_leases_tenant_active_idx').on(table.tenantId, table.releasedAt),
  ],
);

export const executionTickets = pgTable(
  'execution_tickets',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    runId: text('run_id').notNull(),
    callId: text('call_id').notNull(),
    operationId: text('operation_id').notNull(),
    toolName: text('tool_name').notNull(),
    targetResourceId: text('target_resource_id').notNull(),
    capturePoint: text('capture_point').notNull(),
    rawPayloadSha256: text('raw_payload_sha256'),
    canonicalArgsSha256: text('canonical_args_sha256').notNull(),
    serverToolParserNote: text('server_tool_parser_note'),
    evidenceVersion: integer('evidence_version').notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'number' }).notNull(),
    controlEpoch: bigint('control_epoch', { mode: 'number' }).notNull(),
    approvalRef: text('approval_ref').notNull(),
    status: text('status').notNull().default('issued'),
    issuedAt: timestamp('issued_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('execution_tickets_operation_uidx').on(table.operationId),
    uniqueIndex('execution_tickets_run_call_uidx').on(
      table.runId,
      table.callId,
    ),
    check(
      'execution_tickets_status_chk',
      sql`${table.status} IN ('issued', 'consumed', 'revoked', 'expired')`,
    ),
    check(
      'execution_tickets_capture_point_chk',
      sql`${table.capturePoint} IN ('byok_sse_raw_bytes', 'n1x_vllm_raw_response', 'gemini_structured_canonical')`,
    ),
  ],
);
