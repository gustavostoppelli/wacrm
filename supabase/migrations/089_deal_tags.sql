-- ============================================================
-- 089_deal_tags
--
-- Etiquetas no NEGÓCIO (hoje só existem no contato, via contact_tags).
-- Reusa a tabela `tags` (por conta, criadas por admin), agora com `applies_to`. Um negócio
-- aceita várias etiquetas. Ex.: procedimento de interesse numa clínica.
--
-- Idempotent -- safe to run multiple times.
-- ============================================================

CREATE TABLE IF NOT EXISTS deal_tags (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  deal_id UUID NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (deal_id, tag_id)
);

-- Tipo da etiqueta: onde ela pode ser aplicada. Existentes ficam 'contact'
-- (comportamento de hoje); quem cria escolhe 'contact', 'deal' ou 'both'.
ALTER TABLE tags ADD COLUMN IF NOT EXISTS applies_to TEXT NOT NULL DEFAULT 'contact';
ALTER TABLE tags DROP CONSTRAINT IF EXISTS tags_applies_to_check;
ALTER TABLE tags ADD CONSTRAINT tags_applies_to_check CHECK (applies_to IN ('contact', 'deal', 'both'));

CREATE INDEX IF NOT EXISTS idx_deal_tags_deal ON deal_tags(deal_id);
CREATE INDEX IF NOT EXISTS idx_deal_tags_tag ON deal_tags(tag_id);

ALTER TABLE deal_tags ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS deal_tags_select ON deal_tags;
CREATE POLICY deal_tags_select ON deal_tags FOR SELECT USING (
  EXISTS (SELECT 1 FROM deals d WHERE d.id = deal_tags.deal_id AND is_account_member(d.account_id))
);

DROP POLICY IF EXISTS deal_tags_modify ON deal_tags;
CREATE POLICY deal_tags_modify ON deal_tags FOR ALL USING (
  EXISTS (SELECT 1 FROM deals d WHERE d.id = deal_tags.deal_id AND is_account_member(d.account_id, 'agent'))
) WITH CHECK (
  EXISTS (SELECT 1 FROM deals d WHERE d.id = deal_tags.deal_id AND is_account_member(d.account_id, 'agent'))
  AND EXISTS (
    SELECT 1 FROM tags t JOIN deals d ON d.id = deal_tags.deal_id
    WHERE t.id = deal_tags.tag_id AND t.account_id = d.account_id
  )
);
