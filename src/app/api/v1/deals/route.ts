// ============================================================
// POST /api/v1/deals — create a pipeline deal (scope: deals:write)
//
// The generic write path for pushing a lead into a pipeline from
// outside the dashboard (a form, an ads-lead sync, a scraper). The
// linked contact is found-or-created inline (same dedupe path as
// `POST /api/v1/contacts`) — a caller only needs a phone number, not
// an internal contact id, mirroring how `POST /api/v1/messages`
// already auto-creates contacts under `messages:send`.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  findOrCreateContact,
  resolveAuditUserId,
  getContactById,
  ContactError,
} from '@/lib/api/v1/contacts';
import { scheduleRemindersForApiDeal } from '@/lib/deals/api-meeting-reminders';
import { findReusableOpenDeal } from '@/lib/deals/reuse-open-deal';
import { mergeLeadNotes } from '@/lib/ai/lead-notes';
import { resolveTagNames } from '@/lib/deals/tags';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  serializeDeal,
  resolveSource,
  resolvePipelineAndStage,
  resolveMeetingScheduledAt,
  resolveLeadScore,
  DealError,
} from '@/lib/api/v1/deals';

// Etiquetas por nome (só as que já existem na conta; nunca cria). Atrás do
// flag `accounts.feature_flags.deal_tags`: desligado, não aplica nada e
// devolve todos os nomes recebidos como desconhecidos. Best-effort: nunca
// derruba a criação/atualização do negócio.
async function applyTags(
  supabase: SupabaseClient,
  accountId: string,
  dealId: string,
  rawTags: unknown
): Promise<{ applied: string[]; unknown: string[] }> {
  if (!Array.isArray(rawTags) || rawTags.length === 0) {
    return { applied: [], unknown: [] };
  }
  try {
    const { data: account } = await supabase
      .from('accounts')
      .select('feature_flags')
      .eq('id', accountId)
      .maybeSingle();
    const flags = account?.feature_flags as Record<string, unknown> | null;
    if (flags?.deal_tags !== true) {
      const all = rawTags
        .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
        .map((t) => t.trim());
      return { applied: [], unknown: all };
    }
    const { data: accountTags } = await supabase
      .from('tags')
      .select('id, name')
      .eq('account_id', accountId)
      .in('applies_to', ['deal', 'both']);
    const list = (accountTags ?? []) as { id: string; name: string }[];
    const { ids, unknown } = resolveTagNames(rawTags, list);
    if (ids.length > 0) {
      const { error } = await supabase
        .from('deal_tags')
        .upsert(
          ids.map((tag_id) => ({ deal_id: dealId, tag_id })),
          { onConflict: 'deal_id,tag_id' }
        );
      if (error) throw error;
    }
    const applied = list.filter((t) => ids.includes(t.id)).map((t) => t.name);
    return { applied, unknown };
  } catch (tagErr) {
    console.error('[api/v1/deals] tags not applied:', tagErr);
    return { applied: [], unknown: [] };
  }
}

// ============================================================
// GET /api/v1/deals?contact_id= — list a contact's deals (scope: deals:read)
//
// No pagination: a contact has only a handful of deals, so the full
// list is returned in one response.
// ============================================================

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    const url = new URL(request.url);
    const contactId = url.searchParams.get('contact_id');
    if (!contactId) {
      return fail('bad_request', "'contact_id' is required", 400);
    }

    const { data, error } = await ctx.supabase
      .from('deals')
      .select('*')
      .eq('account_id', ctx.accountId)
      .eq('contact_id', contactId);

    if (error) {
      console.error('[api/v1/deals] list error:', error);
      return fail('internal', 'Failed to list deals', 500);
    }

    return ok((data ?? []).map((d) => serializeDeal(d)));
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'deals:write');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const contactInput = body.contact as Record<string, unknown> | undefined;
    const phone =
      typeof contactInput?.phone === 'string' ? contactInput.phone.trim() : '';
    if (!phone) {
      return fail('bad_request', "'contact.phone' is required", 400);
    }

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);

    const { id: contactId, created: contactCreated } = await findOrCreateContact(
      ctx.supabase,
      ctx.accountId,
      auditUserId,
      {
        phone,
        name: typeof contactInput?.name === 'string' ? contactInput.name : undefined,
        email:
          typeof contactInput?.email === 'string' ? contactInput.email : undefined,
        company:
          typeof contactInput?.company === 'string'
            ? contactInput.company
            : undefined,
      }
    );

    // Contato que já existia sem e-mail e agora chegou um (ex.: formulário do
    // site, que exige e-mail pro convite): guarda no contato, pra o agente de
    // IA e o convite da reunião não precisarem pedir de novo. Nunca sobrescreve
    // um e-mail já cadastrado. Best-effort.
    if (!contactCreated && typeof contactInput?.email === 'string' && contactInput.email.trim()) {
      try {
        await ctx.supabase
          .from('contacts')
          .update({ email: contactInput.email.trim() })
          .eq('id', contactId)
          .eq('account_id', ctx.accountId)
          .is('email', null);
      } catch (emailErr) {
        console.error('[api/v1/deals] contact email backfill failed:', emailErr);
      }
    }

    const { pipelineId, stageId } = await resolvePipelineAndStage(
      ctx.supabase,
      ctx.accountId,
      typeof body.pipeline === 'string' ? body.pipeline : undefined,
      typeof body.stage === 'string' ? body.stage : undefined
    );

    const source = resolveSource(body.source);

    const contact = await getContactById(ctx.supabase, ctx.accountId, contactId);
    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim()
        : contact?.name || phone;

    const value =
      typeof body.value === 'number' && Number.isFinite(body.value)
        ? body.value
        : 0;

    // A caller that doesn't specify a currency should get the
    // account's configured one, not the `deals.currency` column's
    // schema-level default ('USD', migration 001) — that default
    // predates per-account currency (migration 021) and silently
    // mislabels every deal a source integration creates without
    // sending `currency` explicitly.
    let currency = typeof body.currency === 'string' ? body.currency : null;
    if (!currency) {
      const { data: account } = await ctx.supabase
        .from('accounts')
        .select('default_currency')
        .eq('id', ctx.accountId)
        .maybeSingle();
      currency = account?.default_currency ?? null;
    }

    const meetingScheduledAt = resolveMeetingScheduledAt(body.meeting_scheduled_at);
    const leadScore = resolveLeadScore(body.lead_score);

    // `reuse_open_deal: true`: se este contato já tem um negócio aberto, recente e
    // da mesma origem (ex.: o lead que o formulário enviou ao informar o contato e
    // agora confirmou o horário), atualiza esse negócio em vez de criar outro.
    // Só mexe na etapa quando a chamada pede uma (`stage`); o envio parcial não
    // pede, então nunca devolve o negócio pro início.
    if (body.reuse_open_deal === true) {
      const reusable = await findReusableOpenDeal(ctx.supabase, ctx.accountId, contactId, source);
      if (reusable) {
        const updates: Record<string, unknown> = {};
        if (typeof body.title === 'string' && body.title.trim()) updates.title = body.title.trim();
        if (typeof body.notes === 'string' && body.notes.trim()) {
          updates.notes = mergeLeadNotes(reusable.notes, body.notes.trim());
        }
        if (typeof body.stage === 'string' && body.stage.trim()) updates.stage_id = stageId;
        if (meetingScheduledAt) updates.meeting_scheduled_at = meetingScheduledAt;
        if (typeof body.meeting_note === 'string' && body.meeting_note.trim()) {
          updates.meeting_note = body.meeting_note.trim();
        }
        if (typeof body.meeting_link === 'string' && body.meeting_link.trim()) {
          updates.meeting_link = body.meeting_link.trim();
        }
        if (typeof body.campaign === 'string' && body.campaign.trim() && !reusable.campaign) {
          updates.campaign = body.campaign.trim();
        }
        let updated: Record<string, unknown> | null = null;
        if (Object.keys(updates).length > 0) {
          const { data, error: updErr } = await ctx.supabase
            .from('deals')
            .update(updates)
            .eq('id', reusable.id)
            .eq('account_id', ctx.accountId)
            .select('*')
            .single();
          if (updErr || !data) {
            console.error('[api/v1/deals] reuse update error:', updErr);
            return fail('internal', 'Failed to update deal', 500);
          }
          updated = data as Record<string, unknown>;
        } else {
          const { data } = await ctx.supabase
            .from('deals')
            .select('*')
            .eq('id', reusable.id)
            .eq('account_id', ctx.accountId)
            .single();
          updated = (data as Record<string, unknown> | null) ?? null;
        }
        if (!updated) return fail('internal', 'Failed to update deal', 500);
        try {
          await scheduleRemindersForApiDeal(ctx.supabase, {
            accountId: ctx.accountId,
            dealId: reusable.id,
            meetingScheduledAt: (updated.meeting_scheduled_at as string | null) ?? null,
            phone,
            contactName: contact?.name ?? null,
          });
        } catch (reminderErr) {
          console.error('[api/v1/deals] meeting reminders not scheduled:', reminderErr);
        }
        const reusedTags = await applyTags(ctx.supabase, ctx.accountId, reusable.id, body.tags);
        return ok(
          {
            ...serializeDeal(updated),
            contact_created: contactCreated,
            reused: true,
            tags: reusedTags.applied,
            tags_unknown: reusedTags.unknown,
          },
          200
        );
      }
    }

    const { data: deal, error } = await ctx.supabase
      .from('deals')
      .insert({
        user_id: auditUserId,
        account_id: ctx.accountId,
        pipeline_id: pipelineId,
        stage_id: stageId,
        contact_id: contactId,
        title,
        value,
        currency,
        notes: typeof body.notes === 'string' ? body.notes.trim() || null : null,
        source,
        campaign:
          typeof body.campaign === 'string' ? body.campaign.trim() || null : null,
        city: typeof body.city === 'string' ? body.city.trim() || null : null,
        lead_score: leadScore,
        status: 'open',
        meeting_scheduled_at: meetingScheduledAt,
        meeting_note:
          typeof body.meeting_note === 'string'
            ? body.meeting_note.trim() || null
            : null,
        meeting_link:
          typeof body.meeting_link === 'string'
            ? body.meeting_link.trim() || null
            : null,
      })
      .select('*')
      .single();

    if (error || !deal) {
      console.error('[api/v1/deals] create error:', error);
      return fail('internal', 'Failed to create deal', 500);
    }

    // Reunião já marcada na criação (ex.: formulário do site que agenda
    // direto na Google Agenda): agenda os lembretes de véspera e 1h antes,
    // como já acontece quando a IA marca a reunião. Best-effort: um erro
    // aqui nunca pode derrubar a criação do negócio.
    try {
      await scheduleRemindersForApiDeal(ctx.supabase, {
        accountId: ctx.accountId,
        dealId: deal.id as string,
        meetingScheduledAt: (deal.meeting_scheduled_at as string | null) ?? null,
        phone,
        contactName: contact?.name ?? null,
      });
    } catch (reminderErr) {
      console.error('[api/v1/deals] meeting reminders not scheduled:', reminderErr);
    }

    const dealTags = await applyTags(ctx.supabase, ctx.accountId, deal.id as string, body.tags);

    return ok(
      {
        ...serializeDeal(deal),
        contact_created: contactCreated,
        tags: dealTags.applied,
        tags_unknown: dealTags.unknown,
      },
      201
    );
  } catch (err) {
    if (err instanceof ContactError || err instanceof DealError) {
      return fail(
        err.status === 400 ? 'bad_request' : 'internal',
        err.message,
        err.status
      );
    }
    return toApiErrorResponse(err);
  }
}
