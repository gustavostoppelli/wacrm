-- Quando o contato ganha um nome de verdade (nome do perfil do WhatsApp,
-- edição manual, IA), os negócios abertos dele que ainda estão com o
-- telefone (ou "Lead sem nome") no título passam a usar esse nome.
-- Nunca sobrescreve um título já personalizado.
CREATE OR REPLACE FUNCTION sync_deal_title_from_contact_name()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.name IS NULL OR btrim(NEW.name) = ''
     OR NEW.name ~ '^[+()0-9 .-]{6,}$'
     OR NEW.name IS NOT DISTINCT FROM OLD.name THEN
    RETURN NEW;
  END IF;

  UPDATE deals
     SET title = btrim(NEW.name)
   WHERE contact_id = NEW.id
     AND status = 'open'
     AND (title IS NULL OR btrim(title) = ''
          OR title ~ '^[+()0-9 .-]{6,}$'
          OR lower(btrim(title)) = 'lead sem nome');
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_deal_title_from_contact_name ON contacts;
CREATE TRIGGER trg_sync_deal_title_from_contact_name
  AFTER UPDATE OF name ON contacts
  FOR EACH ROW
  EXECUTE FUNCTION sync_deal_title_from_contact_name();
