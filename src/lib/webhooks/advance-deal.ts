// ============================================================
// Inbound-webhook deal placement for connections with a fixed
// pipeline/stage (migration 077).
//
// Before: an "open" event only CREATED a deal when the contact had no
// open deal at all, so a buyer who first generated a Pix (deal lands
// in "Aguardando Pagamento") and then paid stayed stuck there — the
// "Compra aprovada" connection pointing at a later stage was ignored.
//
// Now, when the contact already has open deal(s) in the SAME pipeline
// as the connection, any of them sitting in an EARLIER stage (by
// position) is moved forward to the connection's stage. Never moves a
// deal backwards (a late "Carrinho abandonado" after a purchase leaves
// the deal where it is) and never touches deals in other pipelines.
// ============================================================

export interface OpenDeal {
  id: string
  stage_id: string
}

export interface StageInfo {
  id: string
  pipeline_id: string
  position: number
}

export type DealPlacement =
  | { kind: 'create' }
  | { kind: 'advance'; dealIds: string[] }
  | { kind: 'none' }

export function planDealPlacement(
  openDeals: OpenDeal[],
  stages: StageInfo[],
  target: { pipelineId: string; stageId: string },
): DealPlacement {
  if (openDeals.length === 0) return { kind: 'create' }

  const byId = new Map(stages.map((s) => [s.id, s]))
  const targetStage = byId.get(target.stageId)
  if (!targetStage) return { kind: 'none' }

  const behind = openDeals.filter((d) => {
    const cur = byId.get(d.stage_id)
    return cur !== undefined && cur.pipeline_id === target.pipelineId && cur.position < targetStage.position
  })
  return behind.length > 0 ? { kind: 'advance', dealIds: behind.map((d) => d.id) } : { kind: 'none' }
}
