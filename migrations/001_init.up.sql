-- openrouter: initial schema
-- Schema: k9o_<proj_id>_ext_openrouter_connector
--
-- Usage metering only: the model id, token counts and vendor-reported cost per routed request, for the
-- operator's own cost visibility. No prompt or completion text is stored. BYOM is billed by OpenRouter to
-- the customer; this table is not a platform meter.

CREATE TABLE IF NOT EXISTS openrouter_connector_usage (
  id             BIGSERIAL   NOT NULL PRIMARY KEY,
  recorded_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  model          TEXT        NOT NULL,
  input_tokens   BIGINT      NOT NULL DEFAULT 0,
  output_tokens  BIGINT      NOT NULL DEFAULT 0,
  cost_credits   NUMERIC(20,10)
);

CREATE INDEX IF NOT EXISTS idx_openrouter_usage_recorded ON openrouter_connector_usage (recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_openrouter_usage_model ON openrouter_connector_usage (model);
