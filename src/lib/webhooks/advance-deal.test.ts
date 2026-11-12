import { describe, expect, it } from 'vitest'
import { planDealPlacement } from './advance-deal'

const stages = [
  { id: 'novo', pipeline_id: 'p1', position: 0 },
  { id: 'aguardando', pipeline_id: 'p1', position: 4 },
  { id: 'credenciado', pipeline_id: 'p1', position: 5 },
  { id: 'outro', pipeline_id: 'p2', position: 0 },
]
const toCredenciado = { pipelineId: 'p1', stageId: 'credenciado' }

describe('planDealPlacement', () => {
  it('creates a deal when the contact has no open deal', () => {
    expect(planDealPlacement([], stages, toCredenciado)).toEqual({ kind: 'create' })
  })

  it('moves a deal forward (Aguardando Pagamento -> Credenciado)', () => {
    expect(planDealPlacement([{ id: 'd1', stage_id: 'aguardando' }], stages, toCredenciado)).toEqual({
      kind: 'advance',
      dealIds: ['d1'],
    })
  })

  it('never moves a deal backwards', () => {
    expect(
      planDealPlacement([{ id: 'd1', stage_id: 'credenciado' }], stages, { pipelineId: 'p1', stageId: 'novo' }),
    ).toEqual({ kind: 'none' })
  })

  it('leaves a deal already in the target stage alone', () => {
    expect(planDealPlacement([{ id: 'd1', stage_id: 'credenciado' }], stages, toCredenciado)).toEqual({ kind: 'none' })
  })

  it('does not touch deals in another pipeline (and does not create a second one)', () => {
    expect(planDealPlacement([{ id: 'd1', stage_id: 'outro' }], stages, toCredenciado)).toEqual({ kind: 'none' })
  })

  it('does nothing when the target stage is unknown', () => {
    expect(
      planDealPlacement([{ id: 'd1', stage_id: 'novo' }], stages, { pipelineId: 'p1', stageId: 'apagada' }),
    ).toEqual({ kind: 'none' })
  })
})
