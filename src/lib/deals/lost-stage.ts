// Ao marcar um negócio como perdido ele vai para a etapa do funil com
// stage_role = 'lost' (se existir). Ao reabrir, volta para a etapa de
// origem guardada em lost_from_stage_id. Sem etapa 'lost', nada muda.

type StageLite = { id: string; stage_role?: string | null };

export function findLostStageId(stages: StageLite[]): string | null {
  return stages.find((s) => s.stage_role === 'lost')?.id ?? null;
}

/** Campos extras do update ao marcar como perdido. */
export function lostMovePatch(
  stages: StageLite[],
  currentStageId: string,
): { stage_id: string; lost_from_stage_id: string } | null {
  const lostId = findLostStageId(stages);
  if (!lostId || lostId === currentStageId) return null;
  return { stage_id: lostId, lost_from_stage_id: currentStageId };
}

/** Campos extras do update ao reabrir/ganhar um negócio perdido. */
export function reopenMovePatch(
  stages: StageLite[],
  currentStageId: string,
  lostFromStageId: string | null | undefined,
): { stage_id?: string; lost_from_stage_id: null } {
  const lostId = findLostStageId(stages);
  const back =
    lostId === currentStageId &&
    lostFromStageId &&
    stages.some((s) => s.id === lostFromStageId)
      ? lostFromStageId
      : null;
  return back
    ? { stage_id: back, lost_from_stage_id: null }
    : { lost_from_stage_id: null };
}
