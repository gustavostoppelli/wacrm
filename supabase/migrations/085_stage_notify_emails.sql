-- Alerta por e-mail quando um negócio entra numa etapa (coluna) do funil.
-- Complementa pipeline_stages.notify_phone (WhatsApp, migration 061): cada conta
-- escolhe, em Funis → configurar etapas, em quais colunas avisar e quem recebe.
-- Envio via Resend (RESEND_API_KEY / EMAIL_FROM no servidor), pelo mesmo cron.
ALTER TABLE pipeline_stages
  ADD COLUMN IF NOT EXISTS notify_emails TEXT;

COMMENT ON COLUMN pipeline_stages.notify_emails IS
  'E-mails (separados por vírgula) avisados quando um negócio aberto entra nesta etapa. Mesmo dedupe de notify_phone (stage_notify_sent_at). NULL = sem aviso por e-mail.';
