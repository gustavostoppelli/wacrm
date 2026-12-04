// ============================================================
// Shared deal logic for the public API (v1) `/api/v1/deals` endpoint.
//
// Lets an external automation (a lead form, an ads-lead sync script,
// a scraper) push a lead straight into a pipeline stage without going
// through the dashboard. Kept out of the route file for the same
// reason as `contacts.ts`: one serializer, one resolver, unit-
// testable without a live Supabase client.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { isDealSource } from '@/lib/deals/source';

/** Thrown by the helpers below; the route maps `.status`/`.message`. */
export class DealError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'DealError';
    this.status = status;
  }
}

export interface ApiDeal {
  id: string;
  title: string;
  value: number;
  currency: string | null;
  source: string | null;
  /** Free-text campaign/ad/form name — one level more granular than `source`. */
  campaign: string | null;
  /** Free-text city/region, e.g. "Petrópolis, Porto Alegre/RS". */
  city: string | null;
  /** 0-100. wacrm never computes this itself -- set by whatever created
   *  the deal (the public API, an automation, or a human in the form). */
  lead_score: number | null;
  notes: string | null;
  status: string | null;
  pipeline_id: string;
  stage_id: string;
  contact_id: string | null;
  meeting_scheduled_at: string | null;
  meeting_note: string | null;
  meeting_link: string | null;
  created_at: string;
}

export function serializeDeal(row: Record<string, unknown>): ApiDeal {
  return {
    id: row.id as string,
    title: row.title as string,
    value: Number(row.value ?? 0),
    currency: (row.currency as string | null) ?? null,
    source: (row.source as string | null) ?? null,
    campaign: (row.campaign as string | null) ?? null,
    city: (row.city as string | null) ?? null,
    lead_score: (row.lead_score as number | null) ?? null,
    notes: (row.notes as string | null) ?? null,
    status: (row.status as string | null) ?? null,
    pipeline_id: row.pipeline_id as string,
    stage_id: row.stage_id as string,
    contact_id: (row.contact_id as string | null) ?? null,
    meeting_scheduled_at: (row.meeting_scheduled_at as string | null) ?? null,
    meeting_note: (row.meeting_note as string | null) ?? null,
    meeting_link: (row.meeting_link as string | null) ?? null,
    created_at: row.created_at as string,
  };
}

/** Validate an optional caller-supplied `lead_score`: an integer 0-100. */
export function resolveLeadScore(input: unknown): number | null {
  if (input === undefined || input === null || input === '') return null;
  const n = typeof input === 'number' ? input : Number(input);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 100) {
    throw new DealError(`'lead_score' must be an integer between 0 and 100`, 400);
  }
  return n;
}

/**
 * Validate an optional caller-supplied `meeting_scheduled_at`. Mirrors what
 * the AI-agent flow writes to the same column (`recordMeetingScheduled` in
 * `src/lib/ai/auto-reply.ts`) so a deal created via this public endpoint
 * carries the same "meeting scheduled" badge on the dashboard card.
 */
export function resolveMeetingScheduledAt(input: unknown): string | null {
  if (input === undefined || input === null || input === '') return null;
  if (typeof input !== 'string' || Number.isNaN(Date.parse(input))) {
    throw new DealError(
      `'meeting_scheduled_at' must be an ISO 8601 date string`,
      400
    );
  }
  return new Date(input).toISOString();
}

/** Validate an optional caller-supplied `source` against the shared enum. */
export function resolveSource(input: unknown): string | null {
  if (input === undefined || input === null || input === '') return null;
  if (!isDealSource(input)) {
    throw new DealError(
      `'source' must be one of the account's known deal sources`,
      400
    );
  }
  return input;
}

/**
 * Resolve a target pipeline + stage for a new deal.
 *
 * `pipelineName` / `stageName` match case-insensitively against the
 * account's data — the caller (an external script) has no UUIDs to
 * pass, only the names visible in the dashboard. Omitting either
 * falls back to a default: the account's oldest pipeline, and that
 * pipeline's first stage (`position` ascending) — i.e. wherever a
 * deal created by hand in the dashboard would land by default.
 */
export async function resolvePipelineAndStage(
  db: SupabaseClient,
  accountId: string,
  pipelineName?: string | null,
  stageName?: string | null
): Promise<{ pipelineId: string; stageId: string }> {
  // Sem nome de funil: usa o "funil padrão de entrada" da conta (Configurações →
  // Negócios, accounts.default_pipeline_id). Sem esse padrão, cai no funil mais
  // antigo, como sempre foi. Se a coluna ainda não existir (migração 086 não
  // rodada) a leitura falha e também cai no mais antigo, sem quebrar nada.
  let defaultPipelineId: string | null = null;
  if (!pipelineName) {
    const { data: acc } = await db
      .from('accounts')
      .select('default_pipeline_id')
      .eq('id', accountId)
      .maybeSingle();
    defaultPipelineId =
      (acc as { default_pipeline_id?: string | null } | null)?.default_pipeline_id ?? null;
  }

  let pipelineQuery = db
    .from('pipelines')
    .select('id, name')
    .eq('account_id', accountId);
  pipelineQuery = pipelineName
    ? pipelineQuery.ilike('name', pipelineName)
    : defaultPipelineId
      ? pipelineQuery.eq('id', defaultPipelineId)
      : pipelineQuery.order('created_at', { ascending: true });

  const { data: pipelines, error: pipelineErr } = await pipelineQuery.limit(1);
  if (pipelineErr) {
    throw new DealError('Failed to resolve pipeline', 500);
  }
  const pipeline = pipelines?.[0];
  if (!pipeline) {
    throw new DealError(
      pipelineName
        ? `No pipeline named '${pipelineName}' was found`
        : 'This account has no pipelines yet — create one in the dashboard first',
      400
    );
  }

  let stageQuery = db
    .from('pipeline_stages')
    .select('id, name')
    .eq('pipeline_id', pipeline.id);
  stageQuery = stageName
    ? stageQuery.ilike('name', stageName)
    : stageQuery.order('position', { ascending: true });

  const { data: stages, error: stageErr } = await stageQuery.limit(1);
  if (stageErr) {
    throw new DealError('Failed to resolve pipeline stage', 500);
  }
  const stage = stages?.[0];
  if (!stage) {
    throw new DealError(
      stageName
        ? `No stage named '${stageName}' was found in pipeline '${pipeline.name}'`
        : `Pipeline '${pipeline.name}' has no stages yet`,
      400
    );
  }

  return { pipelineId: pipeline.id as string, stageId: stage.id as string };
}

/**
 * Build the partial update for `PATCH /api/v1/deals/{id}` from a
 * request body. Only `title` and `notes` are editable here: a field is
 * updated only when its key is PRESENT (omitted fields stay untouched).
 * `title` must be a non-empty string; `notes` is a string or null
 * (null/blank clears it). Anything else is a 400 rather than a
 * silently-ignored no-op.
 */
export function resolveDealUpdates(
  body: Record<string, unknown>
): Record<string, string | null> {
  const updates: Record<string, string | null> = {};

  if ('title' in body) {
    const title = body.title;
    if (typeof title !== 'string' || !title.trim()) {
      throw new DealError("'title' must be a non-empty string", 400);
    }
    updates.title = title.trim();
  }

  if ('notes' in body) {
    const notes = body.notes;
    if (notes !== null && typeof notes !== 'string') {
      throw new DealError("'notes' must be a string or null", 400);
    }
    updates.notes = typeof notes === 'string' ? notes.trim() || null : null;
  }

  return updates;
}

/**
 * Resolve o id da etapa pelo nome, dentro de um pipeline específico
 * (mesma convenção case-insensitive de `resolvePipelineAndStage`,
 * mas pra quando já se sabe o pipeline e só falta a etapa — usado
 * pelo PATCH, que nunca move um negócio pra outro pipeline).
 */
export async function resolveStageByName(
  db: SupabaseClient,
  pipelineId: string,
  stageName: string
): Promise<string> {
  const { data, error } = await db
    .from('pipeline_stages')
    .select('id')
    .eq('pipeline_id', pipelineId)
    .ilike('name', stageName)
    .limit(1);
  if (error) throw new DealError('Failed to resolve pipeline stage', 500);
  const stage = data?.[0];
  if (!stage) {
    throw new DealError(`No stage named '${stageName}' was found in this deal's pipeline`, 400);
  }
  return stage.id as string;
}
