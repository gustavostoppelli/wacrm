import { describe, it, expect } from 'vitest';
import { findLostStageId, lostMovePatch, reopenMovePatch } from './lost-stage';

const stages = [
  { id: 'a', stage_role: null },
  { id: 'b', stage_role: null },
  { id: 'l', stage_role: 'lost' },
];

describe('lost-stage', () => {
  it('acha a etapa perdida', () => {
    expect(findLostStageId(stages)).toBe('l');
    expect(findLostStageId([{ id: 'a' }])).toBeNull();
  });
  it('move para a etapa perdida guardando a origem', () => {
    expect(lostMovePatch(stages, 'a')).toEqual({ stage_id: 'l', lost_from_stage_id: 'a' });
  });
  it('não move sem etapa perdida ou se já está nela', () => {
    expect(lostMovePatch([{ id: 'a' }], 'a')).toBeNull();
    expect(lostMovePatch(stages, 'l')).toBeNull();
  });
  it('reabre voltando à origem', () => {
    expect(reopenMovePatch(stages, 'l', 'b')).toEqual({ stage_id: 'b', lost_from_stage_id: null });
  });
  it('reabre sem origem ou fora da etapa perdida: só limpa', () => {
    expect(reopenMovePatch(stages, 'l', null)).toEqual({ lost_from_stage_id: null });
    expect(reopenMovePatch(stages, 'a', 'b')).toEqual({ lost_from_stage_id: null });
    expect(reopenMovePatch(stages, 'l', 'gone')).toEqual({ lost_from_stage_id: null });
  });
});
