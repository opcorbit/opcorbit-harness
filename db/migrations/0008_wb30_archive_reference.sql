BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$
DECLARE
  s name := current_schema();
  t text;
  col text;
  r regclass;
  is_int4 boolean;
  is_int8 boolean;
  guard text;
  ddl text[];
BEGIN
  IF s IS NULL THEN RAISE EXCEPTION 'Missing target schema' USING ERRCODE='3F000'; END IF;
  PERFORM pg_catalog.set_config('search_path', format('%I, pg_temp',s), true);
  FOREACH t IN ARRAY ARRAY['wb30_audit','wb30_bots','wb30_bot_roles','wb30_bot_access','wb30_bot_models'] LOOP
    r := to_regclass(format('%I.%I',s,t));
    IF r IS NULL THEN RAISE EXCEPTION 'Missing %.%',s,t USING ERRCODE='42P01'; END IF;
    ddl := ARRAY[]::text[];
    FOREACH col IN ARRAY (CASE WHEN t='wb30_audit' THEN ARRAY['policy_epoch','control_epoch']
                              ELSE ARRAY['policy_epoch'] END) LOOP
      SELECT a.atttypid = 'integer'::regtype, a.atttypid = 'bigint'::regtype INTO STRICT is_int4, is_int8
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid=r AND a.attname=col AND a.attnum>0 AND NOT a.attisdropped AND a.attnotnull;
      IF is_int4 THEN
        ddl := array_append(ddl,format('ALTER COLUMN %I TYPE BIGINT',col));
      ELSIF NOT is_int8 THEN
        RAISE EXCEPTION 'Unexpected type for %.%.%',s,t,col USING ERRCODE='42804';
      END IF;
      guard := t || '_' || col || '_safe';
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
          WHERE c.conrelid=r AND c.conname=guard AND c.contype='c' AND c.convalidated AND c.conenforced
            AND pg_get_expr(c.conbin,c.conrelid)=format('((%I >= 0) AND (%I <= %L::bigint))',col,col,'9007199254740991')) THEN
        IF EXISTS (SELECT FROM pg_catalog.pg_constraint c WHERE c.conrelid=r AND c.conname=guard) THEN
          RAISE EXCEPTION 'Drift in %.%',t,guard USING ERRCODE='42P07';
        END IF;
        ddl := array_append(ddl,format('ADD CONSTRAINT %I CHECK (%I BETWEEN 0 AND 9007199254740991)',guard,col));
      END IF;
    END LOOP;
    IF cardinality(ddl)>0 THEN
      EXECUTE format('ALTER TABLE %I.%I %s',s,t,array_to_string(ddl,', '));
    END IF;
  END LOOP;
END $$;
-- Immutable PG18 manifest. A partial installation must fail before dependent FK/index DDL.
DO $$
DECLARE
  expected CONSTANT jsonb := $manifest$ {
    "c/wb30_attachment_detail/wb30_attachment_detail_pkey": "PRIMARY KEY (tenant_id, attachment_id)",
    "c/wb30_attachment_detail/wb30_attachment_detail_tenant_id_attachment_id_fkey": "FOREIGN KEY (tenant_id, attachment_id) REFERENCES wb30_attachments(tenant_id, attachment_id)",
    "c/wb30_attachment_rows/wb30_attachment_rows_pkey": "PRIMARY KEY (tenant_id, attachment_id, file_revision, sheet, row_number)",
    "c/wb30_attachment_rows/wb30_attachment_rows_row_number_check": "CHECK ((row_number >= 1))",
    "c/wb30_attachment_rows/wb30_attachment_rows_tenant_id_attachment_id_fkey": "FOREIGN KEY (tenant_id, attachment_id) REFERENCES wb30_attachments(tenant_id, attachment_id)",
    "c/wb30_bot_models/wb30_model_budget_safe": "CHECK (((budget_cents >= 0) AND (budget_cents <= '9007199254740991'::bigint)))",
    "c/wb30_budget_reservations/wb30_limit_safe": "CHECK (((budget_limit_cents >= 0) AND (budget_limit_cents <= '9007199254740991'::bigint)))",
    "c/wb30_budget_reservations/wb30_reserved_safe": "CHECK (((reserved_cents >= 0) AND (reserved_cents <= '9007199254740991'::bigint)))",
    "c/wb30_budget_reservations/wb30_settled_safe": "CHECK (((settled_cents >= 0) AND (settled_cents <= '9007199254740991'::bigint)))",
    "c/wb30_decision_bindings/wb30_decision_bindings_check": "CHECK ((committed_version = (submitted_version + 1)))",
    "c/wb30_decision_bindings/wb30_decision_bindings_pkey": "PRIMARY KEY (tenant_id, actor_id, operation_id)",
    "c/wb30_decision_bindings/wb30_decision_bindings_submitted_version_check": "CHECK ((submitted_version >= 1))",
    "c/wb30_decision_bindings/wb30_decision_bindings_tenant_id_actor_id_operation_id_fkey": "FOREIGN KEY (tenant_id, actor_id, operation_id) REFERENCES wb30_operations(tenant_id, actor_id, operation_id)",
    "c/wb30_home_decisions/wb30_home_decisions_check": "CHECK (((recorded_actor_id IS NULL) = (recorded_operation_id IS NULL)))",
    "c/wb30_home_decisions/wb30_home_decisions_check1": "CHECK (((recorded_selected_option_ids IS NULL) = (recorded_operation_id IS NULL)))",
    "c/wb30_home_decisions/wb30_home_decisions_decision_version_check": "CHECK ((decision_version >= 1))",
    "c/wb30_home_decisions/wb30_home_decisions_execution_permission_check": "CHECK ((execution_permission = ANY (ARRAY['hidden'::text, 'none'::text, 'pending'::text, 'granted'::text, 'revoked'::text])))",
    "c/wb30_home_decisions/wb30_home_decisions_pkey": "PRIMARY KEY (tenant_id, decision_id)",
    "c/wb30_home_decisions/wb30_home_decisions_policy_epoch_check": "CHECK (((policy_epoch >= 0) AND (policy_epoch <= '9007199254740991'::bigint)))",
    "c/wb30_home_decisions/wb30_home_decisions_server_state_check": "CHECK ((server_state = ANY (ARRAY['pending'::text, 'needs_evidence'::text, 'verifying'::text, 'resolved'::text, 'revoked'::text])))",
    "c/wb30_home_decisions/wb30_home_decisions_space_key_check": "CHECK (((space_key = 'personal'::text) OR ((space_key COLLATE \"C\") ~ '^project:[a-z0-9][a-z0-9_-]{2,63}$'::text)))",
    "c/wb30_home_decisions/wb30_home_decisions_tenant_id_bot_id_fkey": "FOREIGN KEY (tenant_id, bot_id) REFERENCES wb30_bots(tenant_id, bot_id)",
    "c/wb30_home_decisions/wb30_home_decisions_tenant_id_recorded_actor_id_recorded_o_fkey": "FOREIGN KEY (tenant_id, recorded_actor_id, recorded_operation_id) REFERENCES wb30_operations(tenant_id, actor_id, operation_id)",
    "c/wb30_knowledge_heads/wb30_knowledge_heads_allowed_spaces_check": "CHECK ((jsonb_typeof(allowed_spaces) = 'array'::text))",
    "c/wb30_knowledge_heads/wb30_knowledge_heads_knowledge_version_check": "CHECK ((knowledge_version >= 1))",
    "c/wb30_knowledge_heads/wb30_knowledge_heads_pkey": "PRIMARY KEY (tenant_id, bot_id)",
    "c/wb30_knowledge_heads/wb30_knowledge_heads_policy_epoch_check": "CHECK (((policy_epoch >= 0) AND (policy_epoch <= '9007199254740991'::bigint)))",
    "c/wb30_knowledge_heads/wb30_knowledge_heads_tenant_id_bot_id_fkey": "FOREIGN KEY (tenant_id, bot_id) REFERENCES wb30_bots(tenant_id, bot_id)",
    "c/wb30_model_connections/wb30_model_connections_allowed_spaces_check": "CHECK ((jsonb_typeof(allowed_spaces) = 'array'::text))",
    "c/wb30_model_connections/wb30_model_connections_execution_channel_check": "CHECK ((execution_channel = ANY (ARRAY['offline-stub'::text, 'byok'::text, 'n1x_vllm'::text, 'byos_internal_self_use'::text])))",
    "c/wb30_model_connections/wb30_model_connections_pkey": "PRIMARY KEY (tenant_id, connection_id)",
    "c/wb30_model_connections/wb30_model_connections_status_check": "CHECK ((status = ANY (ARRAY['available'::text, 'degraded'::text, 'offline'::text, 'unavailable'::text])))",
    "c/wb30_outbox_refs/wb30_outbox_refs_physical_event_id_fkey": "FOREIGN KEY (physical_event_id) REFERENCES wb30_outbox(event_id) ON DELETE RESTRICT",
    "c/wb30_outbox_refs/wb30_outbox_refs_pkey": "PRIMARY KEY (physical_event_id)",
    "c/wb30_outbox_refs/wb30_outbox_refs_tenant_id_actor_id_logical_event_id_key": "UNIQUE (tenant_id, actor_id, logical_event_id)",
    "c/wb30_owner_limits/wb30_owner_limits_currency_check": "CHECK (((length(currency) >= 3) AND (length(currency) <= 8)))",
    "c/wb30_owner_limits/wb30_owner_limits_limit_cents_check": "CHECK (((limit_cents >= 0) AND (limit_cents <= '9007199254740991'::bigint)))",
    "c/wb30_owner_limits/wb30_owner_limits_pkey": "PRIMARY KEY (tenant_id, billing_owner, currency)",
    "c/wb30_preference_titles/wb30_preference_titles_pkey": "PRIMARY KEY (tenant_id, preference_id)",
    "c/wb30_preference_titles/wb30_preference_titles_tenant_id_preference_id_fkey": "FOREIGN KEY (tenant_id, preference_id) REFERENCES wb30_bot_preferences(tenant_id, preference_id)",
    "c/wb30_project_policies/wb30_project_policies_pkey": "PRIMARY KEY (tenant_id, space_key)",
    "c/wb30_project_policies/wb30_project_policies_policy_epoch_check": "CHECK (((policy_epoch >= 0) AND (policy_epoch <= '9007199254740991'::bigint)))",
    "c/wb30_project_policies/wb30_project_policies_space_key_check": "CHECK ((btrim(space_key) <> ''::text))",
    "c/wb30_project_policies/wb30_project_policies_tool_modes_check": "CHECK ((jsonb_typeof(tool_modes) = 'object'::text))",
    "c/wb30_role_trial_replies/wb30_role_trial_replies_pkey": "PRIMARY KEY (tenant_id, trial_id)",
    "c/wb30_role_trial_replies/wb30_role_trial_replies_tenant_id_trial_id_fkey": "FOREIGN KEY (tenant_id, trial_id) REFERENCES wb30_bot_trials(tenant_id, trial_id)",
    "c/wb30_run_models/wb30_run_models_actual_execution_channel_check": "CHECK ((actual_execution_channel = ANY (ARRAY['offline-stub'::text, 'byok'::text, 'n1x_vllm'::text, 'byos_internal_self_use'::text])))",
    "c/wb30_run_models/wb30_run_models_pkey": "PRIMARY KEY (tenant_id, run_id)",
    "c/wb30_run_models/wb30_run_models_run_state_check": "CHECK ((run_state = ANY (ARRAY['active'::text, 'completed'::text, 'stopped'::text, 'failed'::text])))",
    "c/wb30_run_models/wb30_run_models_tenant_id_bot_id_fkey": "FOREIGN KEY (tenant_id, bot_id) REFERENCES wb30_bot_models(tenant_id, bot_id)",
    "c/wb30_run_models/wb30_run_models_tenant_id_connection_id_fkey": "FOREIGN KEY (tenant_id, connection_id) REFERENCES wb30_model_connections(tenant_id, connection_id)",
    "c/wb30_run_models/wb30_run_models_tenant_id_request_id_key": "UNIQUE (tenant_id, request_id)",
    "c/wb30_subject_policies/wb30_subject_policies_policy_epoch_check": "CHECK (((policy_epoch >= 0) AND (policy_epoch <= '9007199254740991'::bigint)))",
    "c/wb30_subject_policies/wb30_subject_policies_tenant_id_actor_id_space_key_key": "UNIQUE NULLS NOT DISTINCT (tenant_id, actor_id, space_key)",
    "c/wb30_subject_policies/wb30_subject_policies_tool_modes_check": "CHECK ((jsonb_typeof(tool_modes) = 'object'::text))",
    "c/wb30_sync_mutations/wb30_sync_mutations_actor_id_check": "CHECK (((actor_id COLLATE \"C\") ~ '^[a-z0-9][a-z0-9_-]{2,63}$'::text))",
    "c/wb30_sync_mutations/wb30_sync_mutations_check": "CHECK (((NOT committed) OR ((entity_id IS NOT NULL) AND (entity_version IS NOT NULL))))",
    "c/wb30_sync_mutations/wb30_sync_mutations_control_epoch_check": "CHECK (((control_epoch >= 1) AND (control_epoch <= '9007199254740991'::bigint)))",
    "c/wb30_sync_mutations/wb30_sync_mutations_device_id_check": "CHECK (((device_id COLLATE \"C\") ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'::text))",
    "c/wb30_sync_mutations/wb30_sync_mutations_entity_id_check": "CHECK (((entity_id COLLATE \"C\") ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text))",
    "c/wb30_sync_mutations/wb30_sync_mutations_entity_type_check": "CHECK (((entity_type COLLATE \"C\") ~ '^[a-z][a-z0-9_]{1,47}$'::text))",
    "c/wb30_sync_mutations/wb30_sync_mutations_entity_version_check": "CHECK (((entity_version >= 1) AND (entity_version <= '9007199254740991'::bigint)))",
    "c/wb30_sync_mutations/wb30_sync_mutations_idempotency_key_check": "CHECK (((idempotency_key COLLATE \"C\") ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$'::text))",
    "c/wb30_sync_mutations/wb30_sync_mutations_issuer_fingerprint_check": "CHECK ((((issuer_fingerprint COLLATE \"C\") ~ '^[a-f0-9]{64}$'::text) AND (issuer_fingerprint <> repeat('0'::text, 64))))",
    "c/wb30_sync_mutations/wb30_sync_mutations_operation_id_check": "CHECK (((operation_id COLLATE \"C\") ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'::text))",
    "c/wb30_sync_mutations/wb30_sync_mutations_outbox_operation_id_check": "CHECK (((outbox_operation_id COLLATE \"C\") ~ '^[0-9a-f]{64}$'::text))",
    "c/wb30_sync_mutations/wb30_sync_mutations_outbox_operation_id_key": "UNIQUE (outbox_operation_id)",
    "c/wb30_sync_mutations/wb30_sync_mutations_pkey": "PRIMARY KEY (tenant_id, issuer_fingerprint, idempotency_key)",
    "c/wb30_sync_mutations/wb30_sync_mutations_policy_epoch_check": "CHECK (((policy_epoch >= 0) AND (policy_epoch <= '9007199254740991'::bigint)))",
    "c/wb30_sync_mutations/wb30_sync_mutations_protocol_version_check": "CHECK ((protocol_version = 1))",
    "c/wb30_sync_mutations/wb30_sync_mutations_tenant_id_actor_id_operation_id_fkey": "FOREIGN KEY (tenant_id, actor_id, operation_id) REFERENCES wb30_operations(tenant_id, actor_id, operation_id) ON DELETE RESTRICT",
    "c/wb30_sync_mutations/wb30_sync_mutations_tenant_id_actor_id_operation_id_key": "UNIQUE (tenant_id, actor_id, operation_id)",
    "c/wb30_sync_mutations/wb30_sync_mutations_tenant_id_check": "CHECK (((tenant_id COLLATE \"C\") ~ '^[a-z0-9][a-z0-9_-]{2,63}$'::text))",
    "c/wb30_thread_approvals/wb30_thread_approvals_pkey": "PRIMARY KEY (tenant_id, conversation_id, receipt_id)",
    "c/wb30_thread_approvals/wb30_thread_approvals_tenant_id_actor_id_operation_id_fkey": "FOREIGN KEY (tenant_id, actor_id, operation_id) REFERENCES wb30_sync_mutations(tenant_id, actor_id, operation_id) ON DELETE RESTRICT",
    "c/wb30_thread_approvals/wb30_thread_approvals_tenant_id_conversation_id_project_id_fkey": "FOREIGN KEY (tenant_id, conversation_id, project_id) REFERENCES wb30_conversations(tenant_id, conversation_id, space_project_id) ON DELETE RESTRICT",
    "c/wb30_thread_approvals/wb30_thread_approvals_tenant_id_project_id_receipt_id_fkey": "FOREIGN KEY (tenant_id, project_id, receipt_id) REFERENCES approval_receipts(tenant_id, project_id, receipt_id) ON DELETE RESTRICT",
    "c/wb30_thread_archive/wb30_thread_archive_check": "CHECK (((archived_at IS NULL) OR (archived_at = changed_at)))",
    "c/wb30_thread_archive/wb30_thread_archive_pkey": "PRIMARY KEY (tenant_id, conversation_id)",
    "c/wb30_thread_archive/wb30_thread_archive_tenant_id_actor_id_operation_id_fkey": "FOREIGN KEY (tenant_id, actor_id, operation_id) REFERENCES wb30_sync_mutations(tenant_id, actor_id, operation_id) ON DELETE RESTRICT",
    "c/wb30_thread_archive/wb30_thread_archive_tenant_id_conversation_id_fkey": "FOREIGN KEY (tenant_id, conversation_id) REFERENCES wb30_conversations(tenant_id, conversation_id) ON DELETE RESTRICT",
    "c/wb30_thread_references/wb30_thread_references_canonical_sha256_check": "CHECK (((canonical_sha256 COLLATE \"C\") ~ '^[a-f0-9]{64}$'::text))",
    "c/wb30_thread_references/wb30_thread_references_kind_check": "CHECK ((kind = ANY (ARRAY['contract'::text, 'order'::text, 'url'::text])))",
    "c/wb30_thread_references/wb30_thread_references_pkey": "PRIMARY KEY (tenant_id, kind, canonical_sha256, conversation_id)",
    "c/wb30_thread_references/wb30_thread_references_tenant_id_actor_id_operation_id_fkey": "FOREIGN KEY (tenant_id, actor_id, operation_id) REFERENCES wb30_sync_mutations(tenant_id, actor_id, operation_id) ON DELETE RESTRICT",
    "c/wb30_thread_references/wb30_thread_references_tenant_id_conversation_id_fkey": "FOREIGN KEY (tenant_id, conversation_id) REFERENCES wb30_conversations(tenant_id, conversation_id) ON DELETE RESTRICT",
    "c/wb30_unread_updates/wb30_unread_updates_pkey": "PRIMARY KEY (tenant_id, update_id)",
    "c/wb30_unread_updates/wb30_unread_updates_space_key_check": "CHECK (((space_key = 'personal'::text) OR ((space_key COLLATE \"C\") ~ '^project:[a-z0-9][a-z0-9_-]{2,63}$'::text)))",
    "c/wb30_usage_cache_counts/wb30_usage_cache_counts_cached_input_tokens_check": "CHECK (((cached_input_tokens >= 0) AND (cached_input_tokens <= 2147483647)))",
    "c/wb30_usage_cache_counts/wb30_usage_cache_counts_pkey": "PRIMARY KEY (tenant_id, request_id)",
    "c/wb30_usage_cache_counts/wb30_usage_cache_counts_tenant_id_request_id_fkey": "FOREIGN KEY (tenant_id, request_id) REFERENCES wb30_usage_ledger(tenant_id, request_id)",
    "c/wb30_usage_ledger/wb30_cost_safe": "CHECK (((cost_cents >= 0) AND (cost_cents <= '9007199254740991'::bigint)))",
    "i/wb30_approval_reverse": "CREATE INDEX wb30_approval_reverse ON wb30_thread_approvals USING btree (tenant_id, project_id, receipt_id) [f,f,f] -",
    "i/wb30_approval_tpr": "CREATE UNIQUE INDEX wb30_approval_tpr ON approval_receipts USING btree (tenant_id, project_id, receipt_id) [f,t,f] -",
    "i/wb30_archived_idx": "CREATE INDEX wb30_archived_idx ON wb30_thread_archive USING btree (tenant_id, conversation_id) WHERE (archived_at IS NOT NULL) [f,f,f] (archived_at IS NOT NULL)",
    "i/wb30_att_ta": "CREATE UNIQUE INDEX wb30_att_ta ON wb30_attachments USING btree (tenant_id, attachment_id) [f,t,f] -",
    "i/wb30_attachment_detail_pkey": "CREATE UNIQUE INDEX wb30_attachment_detail_pkey ON wb30_attachment_detail USING btree (tenant_id, attachment_id) [t,t,f] -",
    "i/wb30_attachment_rows_pkey": "CREATE UNIQUE INDEX wb30_attachment_rows_pkey ON wb30_attachment_rows USING btree (tenant_id, attachment_id, file_revision, sheet, row_number) [t,t,f] -",
    "i/wb30_conv_tc": "CREATE UNIQUE INDEX wb30_conv_tc ON wb30_conversations USING btree (tenant_id, conversation_id) [f,t,f] -",
    "i/wb30_conv_tcp": "CREATE UNIQUE INDEX wb30_conv_tcp ON wb30_conversations USING btree (tenant_id, conversation_id, space_project_id) [f,t,f] -",
    "i/wb30_decision_bindings_pkey": "CREATE UNIQUE INDEX wb30_decision_bindings_pkey ON wb30_decision_bindings USING btree (tenant_id, actor_id, operation_id) [t,t,f] -",
    "i/wb30_home_decisions_pkey": "CREATE UNIQUE INDEX wb30_home_decisions_pkey ON wb30_home_decisions USING btree (tenant_id, decision_id) [t,t,f] -",
    "i/wb30_knowledge_heads_pkey": "CREATE UNIQUE INDEX wb30_knowledge_heads_pkey ON wb30_knowledge_heads USING btree (tenant_id, bot_id) [t,t,f] -",
    "i/wb30_model_connections_pkey": "CREATE UNIQUE INDEX wb30_model_connections_pkey ON wb30_model_connections USING btree (tenant_id, connection_id) [t,t,f] -",
    "i/wb30_outbox_refs_operation_idx": "CREATE INDEX wb30_outbox_refs_operation_idx ON wb30_outbox_refs USING btree (tenant_id, actor_id, logical_operation_id) [f,f,f] -",
    "i/wb30_outbox_refs_pkey": "CREATE UNIQUE INDEX wb30_outbox_refs_pkey ON wb30_outbox_refs USING btree (physical_event_id) [t,t,f] -",
    "i/wb30_outbox_refs_tenant_id_actor_id_logical_event_id_key": "CREATE UNIQUE INDEX wb30_outbox_refs_tenant_id_actor_id_logical_event_id_key ON wb30_outbox_refs USING btree (tenant_id, actor_id, logical_event_id) [f,t,f] -",
    "i/wb30_owner_limits_pkey": "CREATE UNIQUE INDEX wb30_owner_limits_pkey ON wb30_owner_limits USING btree (tenant_id, billing_owner, currency) [t,t,f] -",
    "i/wb30_preference_titles_pkey": "CREATE UNIQUE INDEX wb30_preference_titles_pkey ON wb30_preference_titles USING btree (tenant_id, preference_id) [t,t,f] -",
    "i/wb30_project_policies_pkey": "CREATE UNIQUE INDEX wb30_project_policies_pkey ON wb30_project_policies USING btree (tenant_id, space_key) [t,t,f] -",
    "i/wb30_ref_by_thread": "CREATE INDEX wb30_ref_by_thread ON wb30_thread_references USING btree (tenant_id, conversation_id) [f,f,f] -",
    "i/wb30_role_trial_replies_pkey": "CREATE UNIQUE INDEX wb30_role_trial_replies_pkey ON wb30_role_trial_replies USING btree (tenant_id, trial_id) [t,t,f] -",
    "i/wb30_run_models_pkey": "CREATE UNIQUE INDEX wb30_run_models_pkey ON wb30_run_models USING btree (tenant_id, run_id) [t,t,f] -",
    "i/wb30_run_models_tenant_id_request_id_key": "CREATE UNIQUE INDEX wb30_run_models_tenant_id_request_id_key ON wb30_run_models USING btree (tenant_id, request_id) [f,t,f] -",
    "i/wb30_subject_policies_tenant_id_actor_id_space_key_key": "CREATE UNIQUE INDEX wb30_subject_policies_tenant_id_actor_id_space_key_key ON wb30_subject_policies USING btree (tenant_id, actor_id, space_key) NULLS NOT DISTINCT [f,t,t] -",
    "i/wb30_sync_device": "CREATE INDEX wb30_sync_device ON wb30_sync_mutations USING btree (tenant_id, issuer_fingerprint, device_id, created_at DESC) [f,f,f] -",
    "i/wb30_sync_mutations_outbox_operation_id_key": "CREATE UNIQUE INDEX wb30_sync_mutations_outbox_operation_id_key ON wb30_sync_mutations USING btree (outbox_operation_id) [f,t,f] -",
    "i/wb30_sync_mutations_pkey": "CREATE UNIQUE INDEX wb30_sync_mutations_pkey ON wb30_sync_mutations USING btree (tenant_id, issuer_fingerprint, idempotency_key) [t,t,f] -",
    "i/wb30_sync_mutations_tenant_id_actor_id_operation_id_key": "CREATE UNIQUE INDEX wb30_sync_mutations_tenant_id_actor_id_operation_id_key ON wb30_sync_mutations USING btree (tenant_id, actor_id, operation_id) [f,t,f] -",
    "i/wb30_sync_version": "CREATE UNIQUE INDEX wb30_sync_version ON wb30_sync_mutations USING btree (tenant_id, issuer_fingerprint, entity_type, entity_id, entity_version) WHERE committed [f,t,f] committed",
    "i/wb30_thread_approvals_pkey": "CREATE UNIQUE INDEX wb30_thread_approvals_pkey ON wb30_thread_approvals USING btree (tenant_id, conversation_id, receipt_id) [t,t,f] -",
    "i/wb30_thread_archive_pkey": "CREATE UNIQUE INDEX wb30_thread_archive_pkey ON wb30_thread_archive USING btree (tenant_id, conversation_id) [t,t,f] -",
    "i/wb30_thread_references_pkey": "CREATE UNIQUE INDEX wb30_thread_references_pkey ON wb30_thread_references USING btree (tenant_id, kind, canonical_sha256, conversation_id) [t,t,f] -",
    "i/wb30_unread_updates_pkey": "CREATE UNIQUE INDEX wb30_unread_updates_pkey ON wb30_unread_updates USING btree (tenant_id, update_id) [t,t,f] -",
    "i/wb30_usage_cache_counts_pkey": "CREATE UNIQUE INDEX wb30_usage_cache_counts_pkey ON wb30_usage_cache_counts USING btree (tenant_id, request_id) [t,t,f] -",
    "t/wb30_attachment_detail": "r:p:tenant_id text!@\"default\", attachment_id text!@\"default\", unavailable_reason text?@\"default\"",
    "t/wb30_attachment_rows": "r:p:tenant_id text!@\"default\", attachment_id text!@\"default\", file_revision text!@\"default\", sheet text!@\"default\", row_number integer!, cell_values text[]!@\"default\"",
    "t/wb30_decision_bindings": "r:p:tenant_id text!@\"default\", actor_id text!@\"default\", operation_id text!@\"default\", decision_id text!@\"default\", submitted_version integer!, committed_version integer?, selected_option_ids text[]!@\"default\", created_at timestamp with time zone!",
    "t/wb30_home_decisions": "r:p:tenant_id text!@\"default\", decision_id text!@\"default\", bot_id text!@\"default\", space_key text!@\"default\", owner_actor_id text!@\"default\", decision_version integer!, revision text!@\"default\", policy_epoch bigint!, title text!@\"default\", summary text!@\"default\", server_state text!@\"default\", execution_permission text?@\"default\", unread_by_actor_ids text[]!@\"default\", due_day text?@\"default\", recorded_actor_id text?@\"default\", recorded_operation_id text?@\"default\", recorded_selected_option_ids text[]?@\"default\", updated_at timestamp with time zone!",
    "t/wb30_knowledge_heads": "r:p:tenant_id text!@\"default\", bot_id text!@\"default\", owner_actor_id text!@\"default\", allowed_spaces jsonb!, config_actor_ids text[]?@\"default\", knowledge_version integer!, knowledge_revision text!@\"default\", policy_epoch bigint!, updated_at timestamp with time zone!",
    "t/wb30_model_connections": "r:p:tenant_id text!@\"default\", connection_id text!@\"default\", label text!@\"default\", status text!@\"default\", unavailable_reason text?@\"default\", execution_channel text!@\"default\", supported_model_ids text[]!@\"default\", allowed_billing_owners text[]!@\"default\", supported_currencies text[]!@\"default\", allowed_spaces jsonb?, updated_at timestamp with time zone!",
    "t/wb30_outbox_refs": "r:p:physical_event_id text!@\"default\", tenant_id text!@\"default\", actor_id text!@\"default\", logical_event_id text!@\"default\", logical_operation_id text!@\"default\"",
    "t/wb30_owner_limits": "r:p:tenant_id text!@\"default\", billing_owner text!@\"default\", currency text!@\"default\", limit_cents bigint!, updated_at timestamp with time zone!",
    "t/wb30_preference_titles": "r:p:tenant_id text!@\"default\", preference_id text!@\"default\", source_title text!@\"default\"",
    "t/wb30_project_policies": "r:p:tenant_id text!@\"default\", space_key text!@\"default\", tool_modes jsonb!, allowed_bot_ids text[]?@\"default\", grant_ids text[]?@\"default\", policy_epoch bigint!",
    "t/wb30_role_trial_replies": "r:p:tenant_id text!@\"default\", trial_id text!@\"default\", reply text!@\"default\"",
    "t/wb30_run_models": "r:p:tenant_id text!@\"default\", run_id text!@\"default\", request_id text!@\"default\", bot_id text!@\"default\", actor_id text!@\"default\", space_key text!@\"default\", model_revision_snapshot text!@\"default\", configured_model_id text!@\"default\", actual_execution_channel text!@\"default\", actual_model_version text!@\"default\", connection_id text!@\"default\", billing_owner text!@\"default\", run_state text!@\"default\", captured_at timestamp with time zone!, finalized_at timestamp with time zone?",
    "t/wb30_subject_policies": "r:p:tenant_id text!@\"default\", actor_id text!@\"default\", space_key text?@\"default\", tool_modes jsonb!, grant_ids text[]?@\"default\", policy_epoch bigint!",
    "t/wb30_sync_mutations": "r:p:tenant_id text!@\"default\", actor_id text!@\"default\", operation_id text!@\"default\", issuer_fingerprint text!@\"default\", device_id text!@\"default\", protocol_version smallint!, policy_epoch bigint!, control_epoch bigint!, idempotency_key text!@\"default\", entity_type text!@\"default\", entity_id text?@\"default\", entity_version bigint?, committed boolean!=false, outbox_operation_id text!@\"default\", created_at timestamp with time zone!=now()",
    "t/wb30_thread_approvals": "r:p:tenant_id text!@\"default\", conversation_id text!@\"default\", project_id text!@\"default\", receipt_id text!@\"default\", actor_id text!@\"default\", operation_id text!@\"default\", bound_at timestamp with time zone!",
    "t/wb30_thread_archive": "r:p:tenant_id text!@\"default\", conversation_id text!@\"default\", archived_at timestamp with time zone?, actor_id text!@\"default\", operation_id text!@\"default\", changed_at timestamp with time zone!",
    "t/wb30_thread_references": "r:p:tenant_id text!@\"default\", conversation_id text!@\"default\", kind text!@\"default\", canonical_sha256 text!@\"default\", actor_id text!@\"default\", operation_id text!@\"default\", bound_at timestamp with time zone!",
    "t/wb30_unread_updates": "r:p:tenant_id text!@\"default\", update_id text!@\"default\", space_key text!@\"default\", owner_actor_id text!@\"default\", title text!@\"default\", unread_by_actor_ids text[]!@\"default\", updated_at timestamp with time zone!",
    "t/wb30_usage_cache_counts": "r:p:tenant_id text!@\"default\", request_id text!@\"default\", cached_input_tokens integer?"
  } $manifest$::jsonb;
  money_checks CONSTANT text[] := ARRAY['wb30_model_budget_safe','wb30_limit_safe','wb30_reserved_safe','wb30_settled_safe','wb30_cost_safe']::text[];
  new_tables text[];
  actual jsonb;
  drift text;
BEGIN
  SELECT array_agg(substr(k,3) ORDER BY k) INTO new_tables
    FROM jsonb_object_keys(expected) k WHERE left(k,2)='t/';
  IF cardinality(new_tables)<>19 THEN
    RAISE EXCEPTION 'Bad migration manifest' USING ERRCODE='42P07';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_class r
      WHERE r.relnamespace=current_schema()::regnamespace
        AND (expected ? ('t/'||r.relname) OR expected ? ('i/'||r.relname)))
     AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint c
      WHERE c.connamespace=current_schema()::regnamespace AND c.conname=ANY(money_checks)) THEN
    ALTER TABLE wb30_bot_models
      ADD CONSTRAINT wb30_model_budget_safe CHECK (budget_cents BETWEEN 0 AND 9007199254740991);
    ALTER TABLE wb30_budget_reservations
      ADD CONSTRAINT wb30_limit_safe CHECK (budget_limit_cents BETWEEN 0 AND 9007199254740991),
      ADD CONSTRAINT wb30_reserved_safe CHECK (reserved_cents BETWEEN 0 AND 9007199254740991),
      ADD CONSTRAINT wb30_settled_safe CHECK (settled_cents BETWEEN 0 AND 9007199254740991);
    ALTER TABLE wb30_usage_ledger
      ADD CONSTRAINT wb30_cost_safe CHECK (cost_cents BETWEEN 0 AND 9007199254740991);
    CREATE UNIQUE INDEX IF NOT EXISTS wb30_conv_tc ON wb30_conversations(tenant_id,conversation_id);
    CREATE UNIQUE INDEX IF NOT EXISTS wb30_conv_tcp ON wb30_conversations(tenant_id,conversation_id,space_project_id);
    CREATE UNIQUE INDEX IF NOT EXISTS wb30_approval_tpr ON approval_receipts(tenant_id,project_id,receipt_id);
    CREATE TABLE IF NOT EXISTS wb30_sync_mutations (
      tenant_id text NOT NULL CHECK (tenant_id COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{2,63}$'),
      actor_id text NOT NULL CHECK (actor_id COLLATE "C" ~ '^[a-z0-9][a-z0-9_-]{2,63}$'),
      operation_id text NOT NULL CHECK (operation_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
      issuer_fingerprint text NOT NULL CHECK (issuer_fingerprint COLLATE "C" ~ '^[a-f0-9]{64}$' AND issuer_fingerprint <> repeat('0',64)),
      device_id text NOT NULL CHECK (device_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$'),
      protocol_version smallint NOT NULL CHECK (protocol_version=1),
      policy_epoch bigint NOT NULL CHECK (policy_epoch BETWEEN 0 AND 9007199254740991),
      control_epoch bigint NOT NULL CHECK (control_epoch BETWEEN 1 AND 9007199254740991),
      idempotency_key text NOT NULL CHECK (idempotency_key COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$'),
      entity_type text NOT NULL CHECK (entity_type COLLATE "C" ~ '^[a-z][a-z0-9_]{1,47}$'),
      entity_id text CHECK (entity_id COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
      entity_version bigint CHECK (entity_version BETWEEN 1 AND 9007199254740991),
      committed boolean NOT NULL DEFAULT false,
      CHECK (NOT committed OR (entity_id IS NOT NULL AND entity_version IS NOT NULL)),
      outbox_operation_id text NOT NULL UNIQUE CHECK (outbox_operation_id COLLATE "C" ~ '^[0-9a-f]{64}$'),
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(tenant_id,issuer_fingerprint,idempotency_key),
      UNIQUE(tenant_id,actor_id,operation_id),
      FOREIGN KEY(tenant_id,actor_id,operation_id) REFERENCES wb30_operations(tenant_id,actor_id,operation_id) ON DELETE RESTRICT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS wb30_sync_version ON wb30_sync_mutations
      (tenant_id,issuer_fingerprint,entity_type,entity_id,entity_version) WHERE committed;
    CREATE INDEX IF NOT EXISTS wb30_sync_device ON wb30_sync_mutations(tenant_id,issuer_fingerprint,device_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS wb30_outbox_refs (
      physical_event_id text PRIMARY KEY REFERENCES wb30_outbox(event_id) ON DELETE RESTRICT,
      tenant_id text NOT NULL, actor_id text NOT NULL,
      logical_event_id text NOT NULL, logical_operation_id text NOT NULL,
      UNIQUE(tenant_id,actor_id,logical_event_id)
    );
    CREATE INDEX IF NOT EXISTS wb30_outbox_refs_operation_idx
      ON wb30_outbox_refs(tenant_id,actor_id,logical_operation_id);
    CREATE TABLE IF NOT EXISTS wb30_thread_archive (
      tenant_id text NOT NULL, conversation_id text NOT NULL, archived_at timestamptz,
      actor_id text NOT NULL, operation_id text NOT NULL, changed_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,conversation_id),
      FOREIGN KEY(tenant_id,conversation_id) REFERENCES wb30_conversations(tenant_id,conversation_id) ON DELETE RESTRICT,
      FOREIGN KEY(tenant_id,actor_id,operation_id) REFERENCES wb30_sync_mutations(tenant_id,actor_id,operation_id) ON DELETE RESTRICT,
      CHECK (archived_at IS NULL OR archived_at=changed_at)
    );
    CREATE INDEX IF NOT EXISTS wb30_archived_idx ON wb30_thread_archive(tenant_id,conversation_id) WHERE archived_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS wb30_thread_references (
      tenant_id text NOT NULL, conversation_id text NOT NULL, kind text NOT NULL CHECK (kind IN ('contract','order','url')),
      canonical_sha256 text NOT NULL CHECK (canonical_sha256 COLLATE "C" ~ '^[a-f0-9]{64}$'),
      actor_id text NOT NULL, operation_id text NOT NULL, bound_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,kind,canonical_sha256,conversation_id),
      FOREIGN KEY(tenant_id,conversation_id) REFERENCES wb30_conversations(tenant_id,conversation_id) ON DELETE RESTRICT,
      FOREIGN KEY(tenant_id,actor_id,operation_id) REFERENCES wb30_sync_mutations(tenant_id,actor_id,operation_id) ON DELETE RESTRICT
    );
    CREATE INDEX IF NOT EXISTS wb30_ref_by_thread ON wb30_thread_references(tenant_id,conversation_id);
    CREATE TABLE IF NOT EXISTS wb30_thread_approvals (
      tenant_id text NOT NULL, conversation_id text NOT NULL, project_id text NOT NULL, receipt_id text NOT NULL,
      actor_id text NOT NULL, operation_id text NOT NULL, bound_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,conversation_id,receipt_id),
      FOREIGN KEY(tenant_id,conversation_id,project_id) REFERENCES wb30_conversations(tenant_id,conversation_id,space_project_id) ON DELETE RESTRICT,
      FOREIGN KEY(tenant_id,project_id,receipt_id) REFERENCES approval_receipts(tenant_id,project_id,receipt_id) ON DELETE RESTRICT,
      FOREIGN KEY(tenant_id,actor_id,operation_id) REFERENCES wb30_sync_mutations(tenant_id,actor_id,operation_id) ON DELETE RESTRICT
    );
    CREATE INDEX IF NOT EXISTS wb30_approval_reverse ON wb30_thread_approvals(tenant_id,project_id,receipt_id);
    CREATE TABLE IF NOT EXISTS wb30_role_trial_replies (
      tenant_id text NOT NULL, trial_id text NOT NULL, reply text NOT NULL,
      PRIMARY KEY(tenant_id,trial_id), FOREIGN KEY(tenant_id,trial_id) REFERENCES wb30_bot_trials(tenant_id,trial_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_subject_policies (
      tenant_id text NOT NULL, actor_id text NOT NULL, space_key text,
      tool_modes jsonb NOT NULL CHECK (jsonb_typeof(tool_modes)='object'),
      grant_ids text[], policy_epoch bigint NOT NULL CHECK (policy_epoch BETWEEN 0 AND 9007199254740991),
      UNIQUE NULLS NOT DISTINCT(tenant_id,actor_id,space_key)
    );
    CREATE TABLE IF NOT EXISTS wb30_project_policies (
      tenant_id text NOT NULL, space_key text NOT NULL CHECK (btrim(space_key)<>''),
      tool_modes jsonb NOT NULL CHECK (jsonb_typeof(tool_modes)='object'),
      allowed_bot_ids text[], grant_ids text[], policy_epoch bigint NOT NULL CHECK (policy_epoch BETWEEN 0 AND 9007199254740991),
      PRIMARY KEY(tenant_id,space_key)
    );
    CREATE TABLE IF NOT EXISTS wb30_owner_limits (
      tenant_id text NOT NULL, billing_owner text NOT NULL, currency text NOT NULL CHECK (length(currency) BETWEEN 3 AND 8),
      limit_cents bigint NOT NULL CHECK (limit_cents BETWEEN 0 AND 9007199254740991), updated_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,billing_owner,currency)
    );
    CREATE TABLE IF NOT EXISTS wb30_model_connections (
      tenant_id text NOT NULL, connection_id text NOT NULL, label text NOT NULL,
      status text NOT NULL CHECK (status IN ('available','degraded','offline','unavailable')), unavailable_reason text,
      execution_channel text NOT NULL CHECK (execution_channel IN ('offline-stub','byok','n1x_vllm','byos_internal_self_use')),
      supported_model_ids text[] NOT NULL, allowed_billing_owners text[] NOT NULL, supported_currencies text[] NOT NULL,
      allowed_spaces jsonb CHECK (jsonb_typeof(allowed_spaces)='array'), updated_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,connection_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_run_models (
      tenant_id text NOT NULL, run_id text NOT NULL, request_id text NOT NULL, bot_id text NOT NULL, actor_id text NOT NULL,
      space_key text NOT NULL, model_revision_snapshot text NOT NULL, configured_model_id text NOT NULL,
      actual_execution_channel text NOT NULL CHECK (actual_execution_channel IN ('offline-stub','byok','n1x_vllm','byos_internal_self_use')),
      actual_model_version text NOT NULL, connection_id text NOT NULL, billing_owner text NOT NULL,
      run_state text NOT NULL CHECK (run_state IN ('active','completed','stopped','failed')),
      captured_at timestamptz NOT NULL, finalized_at timestamptz,
      PRIMARY KEY(tenant_id,run_id), UNIQUE(tenant_id,request_id),
      FOREIGN KEY(tenant_id,connection_id) REFERENCES wb30_model_connections(tenant_id,connection_id),
      FOREIGN KEY(tenant_id,bot_id) REFERENCES wb30_bot_models(tenant_id,bot_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_usage_cache_counts (
      tenant_id text NOT NULL, request_id text NOT NULL, cached_input_tokens integer CHECK (cached_input_tokens BETWEEN 0 AND 2147483647),
      PRIMARY KEY(tenant_id,request_id), FOREIGN KEY(tenant_id,request_id) REFERENCES wb30_usage_ledger(tenant_id,request_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_knowledge_heads (
      tenant_id text NOT NULL, bot_id text NOT NULL, owner_actor_id text NOT NULL,
      allowed_spaces jsonb NOT NULL CHECK (jsonb_typeof(allowed_spaces)='array'), config_actor_ids text[],
      knowledge_version integer NOT NULL CHECK (knowledge_version>=1), knowledge_revision text NOT NULL,
      policy_epoch bigint NOT NULL CHECK (policy_epoch BETWEEN 0 AND 9007199254740991), updated_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,bot_id), FOREIGN KEY(tenant_id,bot_id) REFERENCES wb30_bots(tenant_id,bot_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_preference_titles (
      tenant_id text NOT NULL, preference_id text NOT NULL, source_title text NOT NULL,
      PRIMARY KEY(tenant_id,preference_id), FOREIGN KEY(tenant_id,preference_id) REFERENCES wb30_bot_preferences(tenant_id,preference_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_home_decisions (
      tenant_id text NOT NULL, decision_id text NOT NULL, bot_id text NOT NULL, space_key text NOT NULL, owner_actor_id text NOT NULL,
      CHECK (space_key='personal' OR space_key COLLATE "C" ~ '^project:[a-z0-9][a-z0-9_-]{2,63}$'),
      decision_version integer NOT NULL CHECK (decision_version>=1), revision text NOT NULL,
      policy_epoch bigint NOT NULL CHECK (policy_epoch BETWEEN 0 AND 9007199254740991), title text NOT NULL, summary text NOT NULL,
      server_state text NOT NULL CHECK (server_state IN ('pending','needs_evidence','verifying','resolved','revoked')),
      execution_permission text CHECK (execution_permission IN ('hidden','none','pending','granted','revoked')),
      unread_by_actor_ids text[] NOT NULL, due_day text, recorded_actor_id text, recorded_operation_id text,
      recorded_selected_option_ids text[], updated_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,decision_id), CHECK ((recorded_actor_id IS NULL)=(recorded_operation_id IS NULL)),
      CHECK ((recorded_selected_option_ids IS NULL)=(recorded_operation_id IS NULL)),
      FOREIGN KEY(tenant_id,bot_id) REFERENCES wb30_bots(tenant_id,bot_id),
      FOREIGN KEY(tenant_id,recorded_actor_id,recorded_operation_id) REFERENCES wb30_operations(tenant_id,actor_id,operation_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_decision_bindings (
      tenant_id text NOT NULL, actor_id text NOT NULL, operation_id text NOT NULL, decision_id text NOT NULL,
      submitted_version integer NOT NULL CHECK (submitted_version>=1), committed_version integer CHECK (committed_version=submitted_version+1),
      selected_option_ids text[] NOT NULL, created_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,actor_id,operation_id),
      FOREIGN KEY(tenant_id,actor_id,operation_id) REFERENCES wb30_operations(tenant_id,actor_id,operation_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_unread_updates (
      tenant_id text NOT NULL, update_id text NOT NULL, space_key text NOT NULL, owner_actor_id text NOT NULL,
      CHECK (space_key='personal' OR space_key COLLATE "C" ~ '^project:[a-z0-9][a-z0-9_-]{2,63}$'),
      title text NOT NULL, unread_by_actor_ids text[] NOT NULL, updated_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,update_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS wb30_att_ta ON wb30_attachments(tenant_id,attachment_id);
    CREATE TABLE IF NOT EXISTS wb30_attachment_detail (
      tenant_id text NOT NULL, attachment_id text NOT NULL, unavailable_reason text,
      PRIMARY KEY(tenant_id,attachment_id), FOREIGN KEY(tenant_id,attachment_id) REFERENCES wb30_attachments(tenant_id,attachment_id)
    );
    CREATE TABLE IF NOT EXISTS wb30_attachment_rows (
      tenant_id text NOT NULL, attachment_id text NOT NULL, file_revision text NOT NULL, sheet text NOT NULL,
      row_number integer NOT NULL CHECK (row_number>=1), cell_values text[] NOT NULL,
      PRIMARY KEY(tenant_id,attachment_id,file_revision,sheet,row_number),
      FOREIGN KEY(tenant_id,attachment_id) REFERENCES wb30_attachments(tenant_id,attachment_id)
    );
  END IF;

  -- Post-DDL check on both first install and replay. Do not derive expectations from the target.
  WITH target AS (
    SELECT r.* FROM pg_catalog.pg_class r WHERE r.relnamespace=current_schema()::regnamespace
  ), manifest_rows(k,v) AS (
    SELECT 't/'||r.relname, r.relkind::text || ':' || r.relpersistence::text || ':' ||
      coalesce(string_agg(format('%I %s%s%s%s%s',a.attname,format_type(a.atttypid,a.atttypmod),
        CASE WHEN a.attnotnull THEN '!' ELSE '?' END,
        CASE WHEN a.attcollation=0 THEN '' ELSE '@'||a.attcollation::regcollation::text END,
        a.attidentity::text || a.attgenerated::text,
        CASE WHEN d.oid IS NULL THEN '' ELSE '='||pg_get_expr(d.adbin,d.adrelid,false) END),
        ', ' ORDER BY a.attnum) FILTER (WHERE a.attnum IS NOT NULL),'')
    FROM target r LEFT JOIN pg_catalog.pg_attribute a
      ON a.attrelid=r.oid AND a.attnum>0 AND NOT a.attisdropped
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
    WHERE r.relname=ANY(new_tables) GROUP BY r.oid,r.relname,r.relkind,r.relpersistence
    UNION ALL
    SELECT 'c/'||r.relname||'/'||c.conname, pg_get_constraintdef(c.oid,false) ||
      CASE WHEN c.convalidated AND c.conenforced AND
        (c.contype<>'f' OR c.confrelid IN (SELECT oid FROM target)) THEN '' ELSE ' INVALID' END
    FROM target r JOIN pg_catalog.pg_constraint c ON c.conrelid=r.oid
    WHERE (r.relname=ANY(new_tables) AND c.contype IN ('p','u','f','c','x'))
       OR (r.relname IN ('wb30_bot_models','wb30_budget_reservations','wb30_usage_ledger')
           AND c.conname=ANY(money_checks))
    UNION ALL
    SELECT 'i/'||i.relname,
      replace(pg_get_indexdef(i.oid,0,false),format(' ON %I.',current_schema()),' ON ') ||
      format(' [%s,%s,%s] %s',x.indisprimary,x.indisunique,x.indnullsnotdistinct,
        coalesce(pg_get_expr(x.indpred,x.indrelid,false),'-')) ||
      CASE WHEN x.indisvalid AND x.indisready AND x.indislive THEN '' ELSE ' INVALID' END
    FROM target i JOIN pg_catalog.pg_index x ON x.indexrelid=i.oid JOIN target r ON r.oid=x.indrelid
    WHERE r.relname=ANY(new_tables)
       OR i.relname IN ('wb30_conv_tc','wb30_conv_tcp','wb30_approval_tpr','wb30_att_ta')
  )
  SELECT jsonb_object_agg(k,v) INTO actual FROM manifest_rows;
  IF actual IS DISTINCT FROM expected THEN
    SELECT coalesce(e.key,a.key) INTO drift
    FROM jsonb_each(expected) e FULL JOIN jsonb_each(actual) a USING (key)
    WHERE e.value IS DISTINCT FROM a.value
    ORDER BY coalesce(e.key,a.key) COLLATE "C" LIMIT 1;
    RAISE EXCEPTION 'WB30 0008 schema drift at %',drift USING ERRCODE = '42P07';
  END IF;
END $$;
COMMIT;
