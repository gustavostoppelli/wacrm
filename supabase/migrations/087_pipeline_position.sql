-- Ordem dos funis por conta (lista suspensa e tela principal de Funis).
-- Antes os funis apareciam sempre por data de criação. Agora cada conta pode mover
-- um funil pra cima/baixo (Funis -> engrenagem -> Ordem do funil).
-- position NULL (funil novo) vai pro fim da lista até alguém mexer; empate desfaz por created_at.
ALTER TABLE pipelines ADD COLUMN IF NOT EXISTS position INT;

-- Mantém a ordem atual (por data de criação) como ponto de partida.
UPDATE pipelines p
   SET position = r.rn
  FROM (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY created_at) - 1 AS rn
      FROM pipelines
  ) r
 WHERE p.id = r.id AND p.position IS NULL;
