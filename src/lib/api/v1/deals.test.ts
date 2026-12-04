import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  serializeDeal,
  resolveSource,
  resolvePipelineAndStage,
  resolveDealUpdates,
  resolveStageByName,
  DealError,
} from './deals';

describe('serializeDeal', () => {
  it('flattens a deal row and nulls missing optional fields', () => {
    const row = {
      id: 'd1',
      title: 'Acme deal',
      value: '1500',
      currency: 'USD',
      source: 'Apify',
      notes: null,
      status: 'open',
      pipeline_id: 'p1',
      stage_id: 's1',
      contact_id: 'c1',
      created_at: '2026-01-01T00:00:00Z',
    };
    expect(serializeDeal(row)).toEqual({
      id: 'd1',
      title: 'Acme deal',
      value: 1500,
      currency: 'USD',
      source: 'Apify',
      campaign: null,
      city: null,
      lead_score: null,
      notes: null,
      status: 'open',
      pipeline_id: 'p1',
      stage_id: 's1',
      contact_id: 'c1',
      meeting_scheduled_at: null,
      meeting_note: null,
      meeting_link: null,
      created_at: '2026-01-01T00:00:00Z',
    });
  });

  it('defaults value to 0 when missing', () => {
    const row = {
      id: 'd2',
      title: 'No value',
      pipeline_id: 'p1',
      stage_id: 's1',
      created_at: '2026-01-01T00:00:00Z',
    };
    expect(serializeDeal(row).value).toBe(0);
  });
});

describe('resolveSource', () => {
  it('returns null for omitted, null, or empty-string input', () => {
    expect(resolveSource(undefined)).toBeNull();
    expect(resolveSource(null)).toBeNull();
    expect(resolveSource('')).toBeNull();
  });

  it('passes through a known source value', () => {
    expect(resolveSource('Apify')).toBe('Apify');
  });

  it('rejects an unknown value with a 400 DealError', () => {
    expect(() => resolveSource('Cold Call')).toThrow(DealError);
    try {
      resolveSource('Cold Call');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DealError);
      expect((err as DealError).status).toBe(400);
    }
  });
});

describe('resolvePipelineAndStage', () => {
  // Minimal fake of the chainable Supabase query builder — enough
  // surface for resolvePipelineAndStage's two queries, nothing more.
  function fakeDb(
    pipelineRows: unknown[],
    stageRows: unknown[],
    defaultPipelineId: string | null = null
  ) {
    let call = 0;
    const chain = (rows: unknown[]) => {
      const builder: Record<string, unknown> = {};
      const self = () => builder;
      builder.select = self;
      builder.eq = self;
      builder.ilike = self;
      builder.order = self;
      builder.limit = () => Promise.resolve({ data: rows, error: null });
      return builder;
    };
    return {
      from: (table: string) => {
        if (table === 'accounts') {
          const b: Record<string, unknown> = {};
          b.select = () => b;
          b.eq = () => b;
          b.maybeSingle = () =>
            Promise.resolve({ data: { default_pipeline_id: defaultPipelineId }, error: null });
          return b;
        }
        call += 1;
        return chain(call === 1 ? pipelineRows : stageRows);
      },
    } as unknown as SupabaseClient;
  }

  it('resolves the named pipeline and stage', async () => {
    const db = fakeDb(
      [{ id: 'p1', name: 'Sales Pipeline' }],
      [{ id: 's1', name: 'Novo Lead' }]
    );
    await expect(
      resolvePipelineAndStage(db, 'acc', 'Sales Pipeline', 'Novo Lead')
    ).resolves.toEqual({ pipelineId: 'p1', stageId: 's1' });
  });

  it('sem nome de funil usa o funil padrão de entrada da conta', async () => {
    const eqCalls: unknown[][] = [];
    const base = fakeDb([{ id: 'p2', name: 'Leads' }], [{ id: 's9', name: 'Novo Lead' }], 'p2');
    const db = {
      from: (t: string) => {
        const b = (base as unknown as { from: (t: string) => Record<string, unknown> }).from(t);
        const eq = b.eq as (...a: unknown[]) => unknown;
        b.eq = (...a: unknown[]) => {
          eqCalls.push(a);
          return eq(...a);
        };
        return b;
      },
    } as unknown as SupabaseClient;
    await expect(resolvePipelineAndStage(db, 'acc', undefined, undefined)).resolves.toEqual({
      pipelineId: 'p2',
      stageId: 's9',
    });
    expect(eqCalls).toContainEqual(['id', 'p2']);
  });

  it('throws a 400 DealError when no pipeline matches', async () => {
    const db = fakeDb([], []);
    await expect(
      resolvePipelineAndStage(db, 'acc', 'Ghost Pipeline', undefined)
    ).rejects.toMatchObject({ status: 400 });
  });

  it('throws a 400 DealError when the pipeline has no stages', async () => {
    const db = fakeDb([{ id: 'p1', name: 'Sales Pipeline' }], []);
    await expect(
      resolvePipelineAndStage(db, 'acc', undefined, undefined)
    ).rejects.toBeInstanceOf(DealError);
  });
});

describe('resolveDealUpdates', () => {
  it('updates only the fields present and trims them', () => {
    expect(resolveDealUpdates({ title: '  Ana  ' })).toEqual({ title: 'Ana' });
    expect(resolveDealUpdates({ notes: 'x' })).toEqual({ notes: 'x' });
    expect(resolveDealUpdates({})).toEqual({});
  });

  it('clears notes with null or blank, but never the title', () => {
    expect(resolveDealUpdates({ notes: null })).toEqual({ notes: null });
    expect(resolveDealUpdates({ notes: '   ' })).toEqual({ notes: null });
    expect(() => resolveDealUpdates({ title: '  ' })).toThrow(DealError);
    expect(() => resolveDealUpdates({ title: null })).toThrow(DealError);
  });

  it('rejects wrong types with a 400', () => {
    expect(() => resolveDealUpdates({ title: 5 })).toThrow(DealError);
    expect(() => resolveDealUpdates({ notes: 5 })).toThrow(DealError);
  });
});

describe('resolveStageByName', () => {
  function makeDb(stages: Array<{ id: string; name: string }>) {
    return {
      from: () => ({
        select: () => ({
          eq: () => ({
            ilike: (_col: string, pattern: string) => ({
              limit: () =>
                Promise.resolve({
                  data: stages.filter(
                    (s) => s.name.toLowerCase() === pattern.toLowerCase()
                  ),
                  error: null,
                }),
            }),
          }),
        }),
      }),
    } as unknown as SupabaseClient;
  }

  it('resolves the stage id by exact (case-insensitive) name', async () => {
    const db = makeDb([{ id: 'stage-2', name: 'Segundo Contato' }]);
    const id = await resolveStageByName(db, 'pipe-1', 'segundo contato');
    expect(id).toBe('stage-2');
  });

  it('throws DealError 400 when no stage matches', async () => {
    const db = makeDb([]);
    await expect(
      resolveStageByName(db, 'pipe-1', 'Etapa Inexistente')
    ).rejects.toMatchObject({ status: 400 });
  });
});
