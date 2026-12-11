-- Aviso da manhã (9h) com os leads que vencem o 2º contato no dia: guarda a
-- data do último envio por conta, para sair uma vez só por dia.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS second_contact_alert_last_sent_date DATE;
