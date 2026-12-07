-- Nova função de etapa: 'lost'. Ao marcar um negócio como perdido, ele
-- vai sozinho para a etapa com essa função (no máximo uma por funil).
-- lost_from_stage_id guarda a etapa de origem para reabrir o negócio
-- no mesmo lugar. Sem etapa 'lost' configurada, nada muda.
ALTER TABLE pipeline_stages DROP CONSTRAINT IF EXISTS pipeline_stages_stage_role_check;
ALTER TABLE pipeline_stages
  ADD CONSTRAINT pipeline_stages_stage_role_check
  CHECK (stage_role IS NULL OR stage_role IN ('meeting_scheduled', 'price_sent', 'lost'));

CREATE UNIQUE INDEX IF NOT EXISTS pipeline_stages_one_lost_per_pipeline
  ON pipeline_stages(pipeline_id) WHERE stage_role = 'lost';

ALTER TABLE deals
  ADD COLUMN IF NOT EXISTS lost_from_stage_id UUID REFERENCES pipeline_stages(id) ON DELETE SET NULL;
