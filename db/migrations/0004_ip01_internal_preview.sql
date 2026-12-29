-- IP01 private drafts, internal report versions, two-seat receipts and history.
BEGIN;

CREATE TABLE "ip01_drafts" (
	"draft_id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"bot_id" text NOT NULL,
	"version" integer NOT NULL,
	"body" text NOT NULL,
	"work_item_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ip01_drafts_work_item_id_unique" UNIQUE("work_item_id"),
	CONSTRAINT "ip01_drafts_positive_version_chk" CHECK ("ip01_drafts"."version" > 0)
);
;

CREATE TABLE "ip01_internal_report_versions" (
	"tenant_id" text NOT NULL,
	"project_id" text NOT NULL,
	"report_id" text NOT NULL,
	"version" integer NOT NULL,
	"original_ref" text NOT NULL,
	"sha256" text NOT NULL,
	"t4_decision_id" text NOT NULL,
	"author_actor_id" text NOT NULL,
	"rv1_actor_id" text NOT NULL,
	"rv2_actor_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	"revealed_at" timestamp with time zone,
	CONSTRAINT "ip01_versions_pk" PRIMARY KEY("tenant_id","project_id","report_id","version"),
	CONSTRAINT "ip01_versions_binding_uq" UNIQUE("tenant_id","project_id","report_id","version","sha256","t4_decision_id"),
	CONSTRAINT "ip01_versions_original_uq" UNIQUE("tenant_id","project_id","report_id","original_ref"),
	CONSTRAINT "ip01_versions_positive" CHECK ("ip01_internal_report_versions"."version" > 0),
	CONSTRAINT "ip01_versions_sha256" CHECK ("ip01_internal_report_versions"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ip01_versions_original" CHECK (btrim("ip01_internal_report_versions"."original_ref") <> '' AND btrim("ip01_internal_report_versions"."t4_decision_id") <> ''),
	CONSTRAINT "ip01_versions_distinct_reviewers" CHECK (
    "ip01_internal_report_versions"."rv1_actor_id" <> "ip01_internal_report_versions"."rv2_actor_id"
    AND "ip01_internal_report_versions"."author_actor_id" NOT IN ("ip01_internal_report_versions"."rv1_actor_id", "ip01_internal_report_versions"."rv2_actor_id")
  )
);
;

CREATE TABLE "ip01_review_receipts" (
	"tenant_id" text NOT NULL,
	"project_id" text NOT NULL,
	"report_id" text NOT NULL,
	"version" integer NOT NULL,
	"seat_id" text NOT NULL,
	"sha256" text NOT NULL,
	"t4_decision_id" text NOT NULL,
	"reviewer_actor_id" text NOT NULL,
	"verdict" text NOT NULL,
	"rationale" text NOT NULL,
	"actual_model" text,
	"usage_tokens" integer,
	"usage_cost_cents" integer,
	"findings" jsonb NOT NULL,
	"sealed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ip01_receipts_pk" PRIMARY KEY("tenant_id","project_id","report_id","version","seat_id"),
	CONSTRAINT "ip01_receipts_reviewer_uq" UNIQUE("tenant_id","project_id","report_id","version","reviewer_actor_id"),
	CONSTRAINT "ip01_receipts_seat" CHECK ("ip01_review_receipts"."seat_id" IN ('RV1', 'RV2')),
	CONSTRAINT "ip01_receipts_verdict" CHECK ("ip01_review_receipts"."verdict" IN ('approve', 'request_changes', 'p0_block')),
	CONSTRAINT "ip01_receipts_usage" CHECK ("ip01_review_receipts"."usage_tokens" >= 0 AND "ip01_review_receipts"."usage_cost_cents" >= 0),
	CONSTRAINT "ip01_receipts_payload" CHECK (btrim("ip01_review_receipts"."rationale") <> '' AND jsonb_typeof("ip01_review_receipts"."findings") = 'array')
);
;

CREATE TABLE "ip01_review_finding_history" (
	"tenant_id" text NOT NULL,
	"project_id" text NOT NULL,
	"report_id" text NOT NULL,
	"version" integer NOT NULL,
	"event_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ip01_review_finding_history_event_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"seat_id" text NOT NULL,
	"finding_id" text NOT NULL,
	"action" text NOT NULL,
	"reason" text NOT NULL,
	"actor_id" text NOT NULL,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ip01_history_action" CHECK ("ip01_review_finding_history"."action" IN ('adopted', 'rejected', 'evidence_requested')),
	CONSTRAINT "ip01_history_item" CHECK (btrim("ip01_review_finding_history"."finding_id") <> '' AND btrim("ip01_review_finding_history"."reason") <> '')
);
;

ALTER TABLE "ip01_review_receipts" ADD CONSTRAINT "ip01_receipts_version_fk" FOREIGN KEY ("tenant_id","project_id","report_id","version","sha256","t4_decision_id") REFERENCES "ip01_internal_report_versions"("tenant_id","project_id","report_id","version","sha256","t4_decision_id") ON DELETE restrict ON UPDATE no action;

ALTER TABLE "ip01_review_finding_history" ADD CONSTRAINT "ip01_history_receipt_fk" FOREIGN KEY ("tenant_id","project_id","report_id","version","seat_id") REFERENCES "ip01_review_receipts"("tenant_id","project_id","report_id","version","seat_id") ON DELETE restrict ON UPDATE no action;

CREATE INDEX "ip01_drafts_scope_version_idx" ON "ip01_drafts" USING btree ("tenant_id","user_id","project_id","bot_id","draft_id","version");

CREATE UNIQUE INDEX "ip01_versions_one_current" ON "ip01_internal_report_versions" USING btree ("tenant_id","project_id","report_id") WHERE "ip01_internal_report_versions"."superseded_at" IS NULL;

CREATE FUNCTION ip01_guard_report_version() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.revealed_at IS NOT NULL OR NEW.superseded_at IS NOT NULL THEN
        RAISE EXCEPTION 'IP01 versions must start sealed and current' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'IP01 report versions cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF (to_jsonb(NEW) - ARRAY['revealed_at', 'superseded_at']) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['revealed_at', 'superseded_at']) OR OLD.superseded_at IS NOT NULL OR
       (OLD.revealed_at IS NOT NULL AND NEW.revealed_at IS DISTINCT FROM OLD.revealed_at) THEN
      RAISE EXCEPTION 'IP01 original, assignments and completed transitions are immutable'
        USING ERRCODE = '23514';
    END IF;
    IF OLD.revealed_at IS NULL AND NEW.revealed_at IS NOT NULL THEN
      IF NEW.superseded_at IS NOT NULL OR (SELECT count(*) FROM ip01_review_receipts r
        WHERE (r.tenant_id, r.project_id, r.report_id, r.version) =
              (NEW.tenant_id, NEW.project_id, NEW.report_id, NEW.version)
          AND ((r.seat_id = 'RV1' AND r.reviewer_actor_id = NEW.rv1_actor_id)
            OR (r.seat_id = 'RV2' AND r.reviewer_actor_id = NEW.rv2_actor_id))) <> 2 THEN
        RAISE EXCEPTION 'IP01 reveal requires two independently assigned receipts' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END;
  $$;

CREATE TRIGGER ip01_guard_report_version
    BEFORE INSERT OR UPDATE OR DELETE ON ip01_internal_report_versions
    FOR EACH ROW EXECUTE FUNCTION ip01_guard_report_version();

CREATE FUNCTION ip01_reject_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'IP01 sealed receipts and finding history are append-only' USING ERRCODE = '23514';
  END;
  $$;

CREATE TRIGGER ip01_guard_review_receipt
    BEFORE UPDATE OR DELETE ON ip01_review_receipts
    FOR EACH ROW EXECUTE FUNCTION ip01_reject_history_mutation();

CREATE TRIGGER ip01_guard_review_history
    BEFORE UPDATE OR DELETE ON ip01_review_finding_history
    FOR EACH ROW EXECUTE FUNCTION ip01_reject_history_mutation();

CREATE TABLE ip01_conversation_work (
  tenant_id text NOT NULL,
  actor_id text NOT NULL,
  project_id text NOT NULL,
  bot_id text NOT NULL,
  conversation_id text NOT NULL REFERENCES conversations(id),
  state jsonb NOT NULL DEFAULT '{"items":[]}',
  PRIMARY KEY (tenant_id, actor_id, project_id, bot_id, conversation_id)
);

CREATE TABLE ip01_work_summary_outbox (
  work_item_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  actor_id text NOT NULL,
  project_id text NOT NULL,
  revision integer NOT NULL,
  title text NOT NULL
);

CREATE TABLE ip01_approved_draft_sources (
  work_item_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  project_id text NOT NULL,
  bot_id text NOT NULL,
  draft_id text NOT NULL REFERENCES ip01_drafts(draft_id),
  draft_version integer NOT NULL,
  UNIQUE (draft_id, draft_version)
);

-- Only the trusted producer registers the original before T4 can operate on it.
CREATE TABLE ip01_report_origins (
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  report_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  card_id text NOT NULL UNIQUE,
  original_ref text NOT NULL REFERENCES artifacts(id),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  author_actor_id text NOT NULL,
  bot_id text NOT NULL,
  conversation_id text NOT NULL,
  message_id text NOT NULL,
  PRIMARY KEY (tenant_id, project_id, report_id, version)
);

CREATE TRIGGER ip01_guard_report_origin
  BEFORE UPDATE OR DELETE ON ip01_report_origins
  FOR EACH ROW EXECUTE FUNCTION ip01_reject_history_mutation();

CREATE TABLE ip01_report_disposition_commands (
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  actor_id text NOT NULL,
  operation_id text NOT NULL,
  params_sha256 text NOT NULL,
  receipt jsonb,
  PRIMARY KEY (tenant_id, project_id, actor_id, operation_id)
);

CREATE TABLE ip01_formal_authorization_uses (
  authorization_id text PRIMARY KEY,
  operation_id text NOT NULL UNIQUE
);

CREATE TABLE ip01_execution_decisions (
  operation_id text NOT NULL,
  decision_id text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('T4', 'T5')),
  control_epoch bigint NOT NULL,
  confirmed_sequence integer NOT NULL CHECK (confirmed_sequence > 0),
  PRIMARY KEY (operation_id, decision_id, stage)
);

CREATE TRIGGER ip01_guard_execution_decision
  BEFORE UPDATE OR DELETE ON ip01_execution_decisions
  FOR EACH ROW EXECUTE FUNCTION ip01_reject_history_mutation();

COMMIT;
