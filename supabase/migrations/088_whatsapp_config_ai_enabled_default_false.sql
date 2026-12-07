-- ============================================================
-- 088_whatsapp_config_ai_enabled_default_false
--
-- New channels now start with the AI agent OFF. Before this, migration
-- 058 defaulted `ai_enabled` to true, so a freshly connected channel
-- could auto-reply (once an account had an active ai_configs row)
-- before anyone had written the agent's prompt/rules. The account opts
-- a channel IN explicitly in Settings.
--
-- Only changes the DEFAULT for future rows. Existing channels keep
-- their current value (no behaviour change for accounts already live).
--
-- Idempotent -- safe to run multiple times.
-- ============================================================

ALTER TABLE whatsapp_config ALTER COLUMN ai_enabled SET DEFAULT false;
