import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(),
}));

import { requireApiKey } from '@/lib/auth/api-context';
import { forbidden } from '@/lib/api/v1/respond';
vi.mock('@/lib/api/v1/contacts', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/v1/contacts')>(
    '@/lib/api/v1/contacts'
  );
  return {
    ...actual,
    resolveAuditUserId: vi.fn().mockResolvedValue('user-1'),
    findOrCreateContact: vi.fn().mockResolvedValue({ id: 'c1', created: true }),
    getContactById: vi.fn().mockResolvedValue({ id: 'c1', name: 'Jane' }),
  };
});
vi.mock('@/lib/api/v1/deals', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/v1/deals')>(
    '@/lib/api/v1/deals'
  );
  return {
    ...actual,
    resolvePipelineAndStage: vi
      .fn()
      .mockResolvedValue({ pipelineId: 'p1', stageId: 's1' }),
    resolveSource: vi.fn().mockReturnValue(null),
  };
});
vi.mock('@/lib/deals/api-meeting-reminders', () => ({
  scheduleRemindersForApiDeal: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/deals/reuse-open-deal', () => ({
  findReusableOpenDeal: vi.fn(),
}));

import { findReusableOpenDeal } from '@/lib/deals/reuse-open-deal';
import { GET, POST } from './route';

// Records every .eq(column, value) call so tests can assert the scoping filters.
function makeSupabaseStub(
  deals: Array<Record<string, unknown>>,
  eqCalls: Array<[string, unknown]>
) {
  return {
    from: () => ({
      select: () => ({
        eq: (col: string, val: unknown) => {
          eqCalls.push([col, val]);
          return {
            eq: (col2: string, val2: unknown) => {
              eqCalls.push([col2, val2]);
              return Promise.resolve({ data: deals, error: null });
            },
          };
        },
      }),
    }),
  };
}

const DEAL_ROW = {
  id: 'd1',
  title: 'Jane',
  value: 0,
  currency: 'BRL',
  source: null,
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
};

function makePostSupabaseStub(opts: {
  featureFlags: Record<string, unknown> | null;
  accountTags: Array<{ id: string; name: string }>;
  tagsInCalls?: Array<[string, unknown]>;
  upserts: Array<unknown>;
  tagsThrows?: boolean;
}) {
  return {
    from: (table: string) => {
      if (table === 'accounts') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: {
                    default_currency: 'BRL',
                    feature_flags: opts.featureFlags,
                  },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'deals') {
        return {
          insert: () => ({
            select: () => ({
              single: () => Promise.resolve({ data: DEAL_ROW, error: null }),
            }),
          }),
          select: () => ({
            eq: () => ({
              eq: () => ({
                single: () => Promise.resolve({ data: DEAL_ROW, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === 'tags') {
        return {
          select: () => ({
            eq: () => ({
              in: (col: string, vals: unknown) => {
                opts.tagsInCalls?.push([col, vals]);
                if (opts.tagsThrows) return Promise.reject(new Error('boom'));
                return Promise.resolve({ data: opts.accountTags, error: null });
              },
            }),
          }),
        };
      }
      if (table === 'deal_tags') {
        return {
          upsert: (rows: unknown) => {
            opts.upserts.push(rows);
            return Promise.resolve({ error: null });
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
}

function postReq(payload: Record<string, unknown>) {
  return new Request('https://x/api/v1/deals', {
    method: 'POST',
    body: JSON.stringify({ contact: { phone: '+5511999999999' }, ...payload }),
  });
}

describe('POST /api/v1/deals tags', () => {
  it('applies existing tags by name when deal_tags flag is on', async () => {
    const upserts: unknown[] = [];
    const tagsInCalls: Array<[string, unknown]> = [];
    (requireApiKey as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      supabase: makePostSupabaseStub({
        featureFlags: { deal_tags: true },
        accountTags: [{ id: 't1', name: 'Plano Premium' }],
        tagsInCalls,
        upserts,
      }),
      accountId: 'acct-1',
    });
    const res = await POST(postReq({ tags: ['plano premium', 'Inexistente'] }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.tags).toEqual(['Plano Premium']);
    expect(body.data.tags_unknown).toEqual(['Inexistente']);
    expect(upserts).toEqual([[{ deal_id: 'd1', tag_id: 't1' }]]);
    expect(tagsInCalls).toContainEqual(['applies_to', ['deal', 'both']]);
  });

  it('applies nothing when deal_tags flag is not exactly true', async () => {
    const upserts: unknown[] = [];
    const tagsInCalls: Array<[string, unknown]> = [];
    (requireApiKey as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      supabase: makePostSupabaseStub({
        featureFlags: { deal_tags: 'true' },
        accountTags: [{ id: 't1', name: 'Plano Premium' }],
        tagsInCalls,
        upserts,
      }),
      accountId: 'acct-1',
    });
    const res = await POST(postReq({ tags: ['Plano Premium', 'Outra'] }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.tags).toEqual([]);
    expect(body.data.tags_unknown).toEqual(['Plano Premium', 'Outra']);
    expect(upserts).toEqual([]);
    expect(tagsInCalls).toEqual([]);
  });

  it('applies tags in the reused open deal path too', async () => {
    const upserts: unknown[] = [];
    (findReusableOpenDeal as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'd1',
      notes: null,
      campaign: null,
    });
    (requireApiKey as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      supabase: makePostSupabaseStub({
        featureFlags: { deal_tags: true },
        accountTags: [{ id: 't1', name: 'Plano Premium' }],
        upserts,
      }),
      accountId: 'acct-1',
    });
    const res = await POST(
      postReq({ reuse_open_deal: true, tags: ['Plano Premium'] })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.reused).toBe(true);
    expect(body.data.tags).toEqual(['Plano Premium']);
    expect(upserts).toEqual([[{ deal_id: 'd1', tag_id: 't1' }]]);
  });

  it('never fails deal creation when tag application throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    (requireApiKey as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      supabase: makePostSupabaseStub({
        featureFlags: { deal_tags: true },
        accountTags: [],
        upserts: [],
        tagsThrows: true,
      }),
      accountId: 'acct-1',
    });
    const res = await POST(postReq({ tags: ['Plano Premium'] }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.tags).toEqual([]);
    expect(body.data.tags_unknown).toEqual([]);
    spy.mockRestore();
  });
});

describe('GET /api/v1/deals', () => {
  it('requires the deals:read scope', async () => {
    (requireApiKey as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      forbidden('Missing scope: deals:read')
    );
    const req = new Request('https://x/api/v1/deals?contact_id=c1');
    const res = await GET(req);
    expect(res.status).toBe(403);
    expect(requireApiKey).toHaveBeenCalledWith(expect.any(Request), 'deals:read');
  });

  it('lists deals for the given contact, scoped to the account', async () => {
    const eqCalls: Array<[string, unknown]> = [];
    (requireApiKey as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      supabase: makeSupabaseStub(
        [
          {
            id: 'd1',
            title: 'Dr. Teste',
            value: 0,
            currency: null,
            source: null,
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
          },
        ],
        eqCalls
      ),
      accountId: 'acct-1',
    });
    const req = new Request('https://x/api/v1/deals?contact_id=c1');
    const res = await GET(req);
    expect(requireApiKey).toHaveBeenLastCalledWith(expect.any(Request), 'deals:read');
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe('d1');
    expect(eqCalls).toContainEqual(['account_id', 'acct-1']);
    expect(eqCalls).toContainEqual(['contact_id', 'c1']);
  });

  it('rejects a request missing contact_id', async () => {
    (requireApiKey as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      supabase: makeSupabaseStub([], []),
      accountId: 'acct-1',
    });
    const req = new Request('https://x/api/v1/deals');
    const res = await GET(req);
    expect(res.status).toBe(400);
  });
});
