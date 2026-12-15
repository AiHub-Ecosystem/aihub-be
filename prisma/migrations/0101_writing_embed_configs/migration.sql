-- Writing embed origin configurations (#2412, ADR-0254 decisions 19, 27 and
-- 28). One configuration per Organization and Environment in the control
-- plane; the public embed_id names it in the embed URL. Origin shape is
-- validated by the operator use case; the 20-origin ceiling is backstopped
-- here.
--
-- Compatibility: this migration only adds a new table.

CREATE TABLE writing_embed_configs (
  embed_id TEXT PRIMARY KEY CHECK (embed_id ~ '^emb_[0-9A-HJKMNP-TV-Z]{26}$'),
  organization_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  origins TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(origins) <= 20),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT writing_embed_configs_org_env_key UNIQUE (organization_id, environment)
);
