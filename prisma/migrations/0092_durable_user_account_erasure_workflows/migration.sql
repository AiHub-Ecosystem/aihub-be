CREATE TABLE user_account_erasure_workflows (
  operation_id text PRIMARY KEY,
  user_account_id text NOT NULL,
  status text NOT NULL DEFAULT 'accepted',
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  completed_at timestamptz(6),
  CONSTRAINT user_account_erasure_workflows_account_key UNIQUE (user_account_id),
  CONSTRAINT user_account_erasure_workflows_account_fk
    FOREIGN KEY (user_account_id) REFERENCES user_accounts(id) ON DELETE RESTRICT,
  CONSTRAINT user_account_erasure_workflows_status_check
    CHECK (status IN ('accepted', 'in_progress', 'completed', 'action_required', 'abandoned'))
);

CREATE TABLE user_account_erasure_steps (
  operation_id text NOT NULL,
  step_name text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0, -- squawk-ignore prefer-bigint-over-int -- bounded recovery attempt count; approved: ADR-0231
  last_error_code text,
  completion_evidence jsonb,
  claim_token bigint NOT NULL DEFAULT 0,
  claimed_by text,
  lease_expires_at timestamptz(6),
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT user_account_erasure_steps_pkey PRIMARY KEY (operation_id, step_name),
  CONSTRAINT user_account_erasure_steps_workflow_fk
    FOREIGN KEY (operation_id) REFERENCES user_account_erasure_workflows(operation_id) ON DELETE CASCADE,
  CONSTRAINT user_account_erasure_steps_status_check
    CHECK (status IN ('pending', 'running', 'completed', 'failed', 'unresolved', 'action_required', 'abandoned')),
  CONSTRAINT user_account_erasure_steps_error_code_check
    CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$')
);

CREATE INDEX user_account_erasure_steps_recovery_idx
  ON user_account_erasure_steps (status, lease_expires_at);
