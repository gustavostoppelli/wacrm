-- Funil padrão de entrada por conta.
-- Quando um lead entra (formulário do site, Meta, WhatsApp direto, API) sem dizer
-- em qual funil, o FuseHub usava o funil MAIS ANTIGO da conta. Agora cada conta
-- escolhe, em Configurações → Negócios, o funil que recebe os leads novos.
-- NULL = comportamento antigo (funil mais antigo), então nada muda até alguém escolher.
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS default_pipeline_id UUID REFERENCES pipelines(id) ON DELETE SET NULL;

COMMENT ON COLUMN accounts.default_pipeline_id IS
  'Funil que recebe os leads novos quando a origem não informa o funil. NULL = funil mais antigo da conta.';
