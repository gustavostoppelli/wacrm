import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildLeadContextBlock } from './lead-context'
import { extractLeadName, isPlaceholderName, mergeLeadNotes } from './lead-notes'
import { reconcileMeetingAt } from './meeting-date'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import { engineSendText } from '@/lib/flows/meta-send'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { isWithinBusinessHours, nextBusinessHourStart } from './business-hours'
import { getSdrIaConfig } from '@/lib/sdr-ia/config'
import { buildSdrLeadContextBlock, moveSdrDealStage } from '@/lib/sdr-ia/cadence'
import { findOpenDealForContact } from '@/lib/deals/find-or-create-open-deal'
import { markOffIcpPostPending } from '@/lib/off-icp-followup'
import { resolveTagNames } from '@/lib/deals/tags'
import { ensureMeetingScheduled } from './meeting-scheduling'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiConfig } from './types'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
/** Enviada ao lead quando o agente transfere pra humano sem ter escrito nada. */
export const HANDOFF_HOLDING_MESSAGE =
  'Vou chamar alguém do time pra te ajudar por aqui. Já já te respondem.'

export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId } = args

  try {
    const db = supabaseAdmin()

    // Any real inbound message means the lead is no longer silent --
    // cancel whatever re-engagement nudge might be pending for this
    // conversation, regardless of what happens next in this dispatch
    // (a fresh one is scheduled below only if this turn ends in a
    // normal, non-handoff auto-reply).
    await db.from('conversation_followups').delete().eq('conversation_id', conversationId)
    // Same cancellation as above, for a pending [[REACTIVATE: ...]]
    // wake-up: the lead already wrote back on their own, so the
    // scheduled proactive nudge is now redundant (a fresh one is
    // scheduled below only if this turn's reply itself asks for one).
    await db.from('conversation_reactivations').delete().eq('conversation_id', conversationId)

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count, whatsapp_config_id')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread
    if (conv.ai_autoreply_disabled) return // handed off / turned off here
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) return

    // Business hours: the model has no way to "hold" a reply and send
    // it later on its own — it only runs reactively, once, per
    // inbound. So this is enforced here, deterministically, instead
    // of trusting prompt text the model can't actually act on. An
    // off-hours inbound gets an immediate canned ack (not from the
    // LLM) and the real reply is deferred to the next window via
    // ai_pending_replies, drained by /api/automations/cron.
    if (
      config.businessHoursEnabled &&
      !isWithinBusinessHours({
        enabled: true,
        startHour: config.businessHoursStart,
        endHour: config.businessHoursEnd,
        timezone: config.businessHoursTimezone,
      })
    ) {
      // Exception: a lead the SDR IA cold-contacted is recognized by
      // the dedicated WhatsApp channel the SDR wizard assigns it (see
      // lib/sdr-ia/send.ts) -- replying on their own, even off-hours,
      // means the outreach worked, so they get a real reply right
      // away instead of the canned ack + next-window deferral every
      // other conversation gets.
      const isFromSdrIa = await conversationIsFromSdrIa(
        db,
        accountId,
        conv.whatsapp_config_id as string | null,
      )
      if (!isFromSdrIa) {
        await scheduleOffHoursReply(db, {
          accountId,
          conversationId,
          contactId,
          configOwnerUserId,
          config,
        })
        return
      }
    }

    const messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0) return

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Ground the reply in the account's knowledge base (best-effort).
    const knowledge = await retrieveKnowledge(
      db,
      accountId,
      config,
      latestUserMessage(messages),
    )

    // A lead the SDR IA cold-contacted: the agent sees only the chat, so
    // hand it the facts (name, clinic, specialty, local, "we opened this
    // conversation") it cannot read from the CRM itself.
    const sdrLeadContext = await buildSdrLeadContextBlock(db, accountId, contactId).catch(() => null)
    // Lead que NÃO é de prospecção fria (formulário do site, anúncio,
    // indicação): o agente também só via o chat. Dá a ele o contexto do
    // CRM (segmento, e-mail, reunião marcada, anotações do negócio).
    const crmLeadContext = sdrLeadContext
      ? null
      : await buildLeadContextBlock(db, accountId, contactId, config.businessHoursTimezone)
    const extraLeadContext = sdrLeadContext ?? crmLeadContext
    const systemPrompt = buildSystemPrompt({
      userPrompt: extraLeadContext
        ? `${config.systemPrompt ?? ''}

${extraLeadContext}`
        : config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      timezone: config.businessHoursTimezone,
    })

    const { text, handoff, meetingNote, meetingAt, meetingEmail, notes, tags, reactivateAt, reactivateReason, closed, offIcp, usage } =
      await generateReply({ config, systemPrompt, messages })

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    // Send the model's own direct reply FIRST, before any side-effect
    // follow-up (meeting link, qualification follow-up question) below —
    // those read as a reaction to this message, so sending them first
    // (as a bug once did: see issue found 2026-10-10 testing) put the
    // conversation visibly out of order, e.g. the Meet link and "me
    // passa o nome da clínica" arriving BEFORE "Confirmado pra amanhã
    // às 14h! Te espero lá." On a handoff turn there is no customer-
    // facing send here — we still fall through to the shared block
    // below, since a meeting/notes/reactivation signal from the SAME
    // turn that also hands off must still be recorded.
    if (handoff || !text) {
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      })
      const update: Record<string, unknown> = {
        ai_autoreply_disabled: true,
        ai_handoff_summary: summary,
      }
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId && !conv.assigned_agent_id) {
        update.assigned_agent_id = config.handoffAgentId
      }
      await db.from('conversations').update(update).eq('id', conversationId)

      // O lead nunca pode ficar sem resposta numa transferência. Antes, o
      // texto que o modelo escrevia junto com o [[HANDOFF]] era descartado
      // e nada chegava ao lead (bug real, 02/12/2026: lead pediu pra
      // remarcar, o agente transferiu e ficou em silêncio). Agora vai o
      // texto do próprio modelo; se ele não escreveu nada, uma mensagem
      // curta de espera. Best-effort: falha de envio não pode impedir o
      // resto do turno (reunião, notas, reativação).
      try {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text: text && text.trim() ? text : HANDOFF_HOLDING_MESSAGE,
          aiGenerated: true,
        })
      } catch (sendErr) {
        console.error('[ai auto-reply] handoff message not sent:', sendErr)
      }
    } else {
      // Atomically claim a reply slot: the cap check + increment happen in
      // one UPDATE, so concurrent inbounds can never overshoot the cap. If
      // another inbound just took the last slot, `claimed` is false and we
      // skip the send. (We consume a slot slightly before the send lands —
      // fail-safe: under-reply rather than over-reply.)
      const { data: claimed, error: claimErr } = await db.rpc(
        'claim_ai_reply_slot',
        {
          conversation_id: conversationId,
          max_replies: config.autoReplyMaxPerConversation,
        },
      )
      if (claimErr) {
        // A real error here (vs. losing the cap race) is almost always a
        // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
        // service role, or the migration not applied. Log it loudly: a
        // silent return makes "auto-reply never fires" undiagnosable.
        console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
        return
      }
      if (claimed === true) {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text,
          aiGenerated: true,
        })

        // A normal (non-handoff) reply just went out -- if the lead goes
        // quiet from here, nudge them once in ~4 business hours. Any
        // inbound message (including their reply) cancels this via the
        // delete at the top of this function; the cron reschedules a 2nd
        // attempt for the next business day if the 1st also goes unanswered.
        // Not when the model closed the conversation ([[CLOSE]]): the lead
        // declined, so a "só passando pra saber" nudge would be spam.
        if (config.followupEnabled && !closed) {
          await scheduleFollowup(db, {
            accountId,
            conversationId,
            contactId,
            configOwnerUserId,
            attempt: 1,
            sendAt: clampToBusinessHours(new Date(Date.now() + 4 * 60 * 60_000), config),
            lastOutboundAt: new Date(),
          })
        }
        // Lead fora do perfil encerrado com carinho: marca para o cron mandar a
        // 2ª mensagem (post do Instagram) daqui a alguns minutos.
        if (offIcp) {
          await markOffIcpPostPending(db, { accountId, contactId, ownerUserId: configOwnerUserId }).catch((e) =>
            console.error('[ai auto-reply] off-icp post not scheduled:', e),
          )
        }
      } // else: lost the per-conversation cap race — skip the send, but
        // still run the shared block below (meeting/notes/reactivation).
    }

    // The model closed the conversation (decline): a cold-contacted lead
    // goes to the exhausted column and stays out of the cadence.
    if (closed && sdrLeadContext) {
      await moveSdrDealStage(db, accountId, contactId, 'Lead Frio Esgotado').catch(() => 0)
    }

    // A meeting time was just confirmed this turn -- move the deal to
    // the pipeline's designated stage (if the account has one), record
    // what was agreed, (re)schedule attendance-confirmation reminders,
    // and — with an email and Calendar connected — create a real
    // event. Runs regardless of whether this turn also hands off to a
    // human, and AFTER the main reply above, so the link/follow-up
    // question this sends read as a reaction to that reply, not a
    // reply to themselves. Best-effort: a missing deal/stage (no deal
    // linked to this contact, or the pipeline has no meeting_scheduled
    // stage configured) just means nothing moves.
    if (meetingNote) {
      await recordMeetingScheduled(db, {
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        meetingNote,
        // O modelo às vezes erra a conta do dia ("segunda" gravada como terça):
        // o rótulo que o lead leu manda, a data é corrigida pra bater com ele.
        meetingAt: reconcileMeetingAt(meetingAt, meetingNote, new Date(), config.businessHoursTimezone),
        meetingEmail,
        config,
      })
    }

    // The model asked to proactively re-engage at a specific future
    // time the customer/gatekeeper just gave. Runs regardless of
    // handoff — if a human takes the thread over before this fires,
    // dispatchInboundToAiReply's own eligibility gates (assigned
    // agent / ai_autoreply_disabled, checked at the top on the
    // reactivation's own re-entry) safely no-op instead of butting in.
    if (reactivateAt) {
      await scheduleReactivation(db, {
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        sendAt: new Date(reactivateAt),
        reason: reactivateReason,
      })
    }

    // A structured qualification summary was included this turn --
    // written into the deal's notes so a human sees a clean field-by-
    // field summary instead of the raw chat log, matching how leads
    // from the Apify/Meta/site-form bridge already arrive.
    if (notes) {
      await recordQualificationNotes(db, { accountId, contactId, notes, configOwnerUserId })
    }

    // The model tagged the lead (e.g. the procedure of interest) via
    // [[TAG: ...]]: apply it to the deal as a deal tag. Best-effort.
    if (tags && tags.length > 0) {
      await applyDealTagsFromAi(db, { accountId, contactId, tagNames: tags, configOwnerUserId }).catch(
        (e) => console.error('[ai auto-reply] deal tags not applied:', e),
      )
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

/**
 * Thin real-time wrapper around `ensureMeetingScheduled` (shared with
 * the reconciliation job -- see meeting-scheduling.ts): moves the deal
 * linked to this conversation to the pipeline's "meeting scheduled"
 * stage (see migration 041), stamps what was agreed, creates the
 * Calendar event and sends the link. Silently does nothing if there's
 * no deal on this conversation, or the deal's pipeline has no stage
 * tagged for this — native to any account, but only active once one
 * is configured.
 *
 * Also covers rescheduling: this runs again whenever the model
 * confirms a new time (e.g. the lead asked to move it after a
 * reminder) -- ensureMeetingScheduled's idempotency check only
 * short-circuits when the stored `meeting_scheduled_at` matches this
 * call's `meetingAt` exactly, so a genuinely different time falls
 * through and overwrites the stage/note/event/link like before.
 *
 * On top of that, when a real date-time was parsed and
 * `meetingRemindersEnabled` is on, (re)schedules the day-before/
 * hour-before reminders (migration 042) -- but only when
 * ensureMeetingScheduled reports a `dealId` (i.e. it actually found a
 * `meeting_scheduled` stage and wrote the deal's fields this call or a
 * previous one); otherwise there's nothing real for the reminder cron
 * to read and this must stay silent, same as before the extraction.
 */
async function recordMeetingScheduled(
  db: SupabaseClient,
  args: {
    accountId: string
    conversationId: string
    contactId: string
    configOwnerUserId: string
    meetingNote: string
    meetingAt: string | null
    meetingEmail: string | null
    config: AiConfig
  },
): Promise<void> {
  // Sem e-mail na marcação, nada de evento nem de link. O modelo às vezes
  // esquece o e-mail na tag mesmo tendo ele no contexto (teste de
  // 03/12/2026: confirmou a remarcação, a data mudou, mas o link nunca saiu).
  // Não pode depender dele: cai no e-mail já guardado no contato.
  let meetingEmail = args.meetingEmail
  if (!meetingEmail && args.meetingAt) {
    const { data: contactRow } = await db
      .from('contacts')
      .select('email')
      .eq('id', args.contactId)
      .maybeSingle()
    const saved = (contactRow?.email as string | null | undefined)?.trim()
    meetingEmail = saved || null
  }
  args = { ...args, meetingEmail }

  // Record the intent (time + email) BEFORE attempting any side effect
  // below (deal/stage/calendar/message) -- it must exist even if
  // everything after this fails, so the daily reconciliation job has
  // something to revisit. Best-effort: an insert failure here must not
  // block the actual scheduling attempt, so intentId just stays null
  // and ensureMeetingScheduled runs without one (same as before this
  // task).
  let intentId: string | null = null
  if (args.meetingAt && args.meetingEmail) {
    const { data: intent, error } = await db
      .from('ai_meeting_intents')
      .insert({
        account_id: args.accountId,
        conversation_id: args.conversationId,
        contact_id: args.contactId,
        config_owner_user_id: args.configOwnerUserId,
        meeting_at: args.meetingAt,
        meeting_email: args.meetingEmail,
        meeting_note: args.meetingNote,
      })
      .select('id')
      .single()
    if (error) {
      console.error('[ai auto-reply] ai_meeting_intents insert failed:', error)
    } else {
      intentId = intent?.id ?? null
    }
  }

  const result = await ensureMeetingScheduled(db, {
    accountId: args.accountId,
    conversationId: args.conversationId,
    contactId: args.contactId,
    configOwnerUserId: args.configOwnerUserId,
    meetingNote: args.meetingNote,
    meetingAt: args.meetingAt,
    meetingEmail: args.meetingEmail,
    meetingEventLabel: args.config.meetingEventLabel,
    businessHoursTimezone: args.config.businessHoursTimezone,
    intentId,
  })

  // `no_stage` / `no_calendar` are permanent, account-level gaps (no
  // meeting_scheduled pipeline stage configured, or Calendar never
  // connected) -- retrying tomorrow in the daily reconciliation job
  // can never fix either on its own. Close the intent out as
  // `not_applicable` right here, the moment it's first discovered,
  // instead of leaving it unresolved for the reconciliation job to
  // rediscover later. This matters because that job's cron only runs
  // once a day: a same-day booking is routinely already past its
  // 3h-stale threshold by the next run, so without this, the very
  // first time the job ever looks at this intent it could send the
  // lead a false "let's reschedule?" about a flow this account was
  // never going to complete. Best-effort: an update failure here just
  // leaves the intent unresolved, same as before this check existed --
  // the reconciliation job's own `no_stage`/`no_calendar` handling
  // still catches it on the next run.
  if (intentId && (result.reason === 'no_stage' || result.reason === 'no_calendar')) {
    const { error } = await db
      .from('ai_meeting_intents')
      .update({ resolved_at: new Date().toISOString(), resolution: 'not_applicable' })
      .eq('id', intentId)
    if (error) {
      console.error('[ai auto-reply] failed to close not-applicable meeting intent:', intentId, error)
    }
  }

  // Reminder scheduling stays outside ensureMeetingScheduled -- it's
  // real-time-only and needs config.meetingRemindersEnabled, which
  // that shared function's args don't carry. Gated on `result.dealId`
  // (not just `meetingAt`), because ensureMeetingScheduled only sets
  // dealId once it actually found a resolvable `meeting_scheduled`
  // stage and wrote the deal's stage/meeting fields -- when there's
  // no such stage configured, dealId comes back null and this must
  // skip reminders too, same as the pre-extraction `if (!stage)
  // return` guard that sat before this block and prevented scheduling
  // reminders against a deal whose meeting fields were never written.
  if (args.meetingAt && args.config.meetingRemindersEnabled && result.dealId) {
    await scheduleMeetingReminders(db, {
      accountId: args.accountId,
      dealId: result.dealId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      configOwnerUserId: args.configOwnerUserId,
      meetingAt: new Date(args.meetingAt),
      config: args.config,
    })
  }
}

/**
 * Writes a structured qualification summary into the deal's notes,
 * MERGED with whatever the deal already has (see mergeLeadNotes): the
 * model sends the cumulative summary each time, and fields it names
 * update the matching line while the rest of the sheet is kept.
 * Same best-effort "no open deal yet" no-op as recordMeetingScheduled.
 */
async function recordQualificationNotes(
  db: SupabaseClient,
  args: { accountId: string; contactId: string; notes: string; configOwnerUserId: string },
): Promise<void> {
  const { accountId, contactId, notes, configOwnerUserId } = args
  const deal = await findOpenDealForContact(db, accountId, contactId, null, configOwnerUserId)
  if (!deal) return
  // Mescla com a ficha que o negócio já tem (formulário, planilha), em vez de
  // sobrescrever: o resumo da IA só cobre o que ela aprendeu na conversa.
  const { data: current } = await db.from('deals').select('notes').eq('id', deal.id).maybeSingle()
  await db
    .from('deals')
    .update({ notes: mergeLeadNotes((current?.notes as string | null) ?? null, notes) })
    .eq('id', deal.id)

  // O lead disse o nome: troca o telefone/"Lead sem nome" pelo nome real no
  // título do negócio e no contato. Nunca sobrescreve um nome já preenchido.
  const leadName = extractLeadName(notes)
  if (leadName) {
    if (isPlaceholderName(deal.title)) {
      await db.from('deals').update({ title: leadName }).eq('id', deal.id)
    }
    const { data: contact } = await db.from('contacts').select('name').eq('id', contactId).maybeSingle()
    if (isPlaceholderName(contact?.name as string | null | undefined)) {
      await db.from('contacts').update({ name: leadName }).eq('id', contactId)
    }
  }
}

/**
 * Applies the tag names the model asked for to the contact's open deal.
 * Only existing deal tags are used (never created) and only when the
 * account has the `deal_tags` feature flag on, same rule as the public
 * deals API. Unknown names are ignored.
 */
async function applyDealTagsFromAi(
  db: SupabaseClient,
  args: { accountId: string; contactId: string; tagNames: string[]; configOwnerUserId: string },
): Promise<void> {
  const { accountId, contactId, tagNames, configOwnerUserId } = args
  const { data: account } = await db
    .from('accounts')
    .select('feature_flags')
    .eq('id', accountId)
    .maybeSingle()
  const flags = account?.feature_flags as Record<string, unknown> | null
  if (flags?.deal_tags !== true) return

  const deal = await findOpenDealForContact(db, accountId, contactId, null, configOwnerUserId)
  if (!deal) return

  const { data: accountTags } = await db
    .from('tags')
    .select('id, name')
    .eq('account_id', accountId)
    .in('applies_to', ['deal', 'both'])
  const { ids } = resolveTagNames(tagNames, (accountTags ?? []) as { id: string; name: string }[])
  if (ids.length === 0) return

  await db
    .from('deal_tags')
    .upsert(ids.map((tag_id) => ({ deal_id: deal.id, tag_id })), { onConflict: 'deal_id,tag_id' })
}

/**
 * Adjusts a candidate reminder moment into business hours: if it
 * already falls inside the window, it's used as-is (this is how the
 * hour-before reminder normally lands, since meetings are themselves
 * booked in business hours); otherwise it's pushed forward to the
 * next window open (this is the common case for the day-before
 * reminder, which literally computed as "meeting time minus 24h" can
 * land at any hour).
 */
export function clampToBusinessHours(
  at: Date,
  config: AiConfig,
): Date {
  const bh = {
    enabled: true,
    startHour: config.businessHoursStart,
    endHour: config.businessHoursEnd,
    timezone: config.businessHoursTimezone,
  }
  if (!config.businessHoursEnabled || isWithinBusinessHours(bh, at)) return at
  return nextBusinessHourStart(bh, at)
}

/**
 * Replaces any not-yet-sent reminders for this deal with two fresh
 * ones: exactly 1 hour before the meeting, and 1 day before adjusted
 * into business hours (see clampToBusinessHours). Skips a reminder
 * whose computed time has already passed (e.g. the meeting is being
 * confirmed less than 24h out).
 *
 * Exported so the daily reconciliation job (meeting-reconciliation.ts)
 * can call the exact same reminder-scheduling logic after a retry
 * completes a booking that failed live -- otherwise a meeting only
 * ever confirmed via the retroactive job would never get its
 * day-before/hour-before reminders scheduled at all.
 */
export async function scheduleMeetingReminders(
  db: SupabaseClient,
  args: {
    accountId: string
    dealId: string
    conversationId: string
    contactId: string
    configOwnerUserId: string
    meetingAt: Date
    config: AiConfig
  },
): Promise<void> {
  const { accountId, dealId, conversationId, contactId, configOwnerUserId, meetingAt, config } =
    args

  const hourBefore = clampToBusinessHours(
    new Date(meetingAt.getTime() - 60 * 60_000),
    config,
  )
  const dayBefore = clampToBusinessHours(
    new Date(meetingAt.getTime() - 24 * 60 * 60_000),
    config,
  )

  // The meeting time may have just changed (reschedule) — drop
  // whatever wasn't sent yet and recompute from scratch.
  // Apaga TODOS os lembretes do negócio, enviados ou não: a tabela só aceita um
  // de cada tipo por negócio (UNIQUE deal_id+kind), então manter o "véspera" já
  // enviado da data antiga fazia o insert abaixo falhar e a reunião remarcada
  // ficava sem nenhum lembrete (bug real, 03/12/2026).
  await db.from('deal_meeting_reminders').delete().eq('deal_id', dealId)

  const now = Date.now()
  const rows = [
    { kind: 'day_before', send_at: dayBefore },
    { kind: 'hour_before', send_at: hourBefore },
  ]
    .filter((r) => r.send_at.getTime() > now)
    .map((r) => ({
      account_id: accountId,
      deal_id: dealId,
      conversation_id: conversationId,
      contact_id: contactId,
      config_owner_user_id: configOwnerUserId,
      kind: r.kind,
      send_at: r.send_at.toISOString(),
    }))

  if (rows.length > 0) {
    const { error: insertErr } = await db.from('deal_meeting_reminders').insert(rows)
    if (insertErr) console.error('[ai auto-reply] meeting reminders insert failed:', insertErr)
  }
}

/**
 * Schedules (or replaces) the pending re-engagement nudge for this
 * conversation. `UNIQUE(conversation_id)` means only one can be
 * outstanding at a time -- delete-then-insert rather than upsert
 * because `attempt` and `last_outbound_at` both need to move together
 * whenever this is called again.
 */
export async function scheduleFollowup(
  db: SupabaseClient,
  args: {
    accountId: string
    conversationId: string
    contactId: string
    configOwnerUserId: string
    attempt: 1 | 2
    sendAt: Date
    lastOutboundAt: Date
  },
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId, attempt, sendAt, lastOutboundAt } =
    args
  await db.from('conversation_followups').delete().eq('conversation_id', conversationId)
  await db.from('conversation_followups').insert({
    account_id: accountId,
    conversation_id: conversationId,
    contact_id: contactId,
    config_owner_user_id: configOwnerUserId,
    attempt,
    send_at: sendAt.toISOString(),
    last_outbound_at: lastOutboundAt.toISOString(),
  })
}

/**
 * Schedules a proactive wake-up for a customer-stated future time
 * (the [[REACTIVATE: ...]] sentinel — e.g. a gatekeeper saying to
 * call back at 15h). Delete-then-insert like `scheduleFollowup`, so a
 * later REACTIVATE in the same conversation replaces an earlier one
 * rather than erroring on the UNIQUE(conversation_id) constraint.
 */
export async function scheduleReactivation(
  db: SupabaseClient,
  args: {
    accountId: string
    conversationId: string
    contactId: string
    configOwnerUserId: string
    sendAt: Date
    reason: string | null
  },
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId, sendAt, reason } = args
  await db.from('conversation_reactivations').delete().eq('conversation_id', conversationId)
  await db.from('conversation_reactivations').insert({
    account_id: accountId,
    conversation_id: conversationId,
    contact_id: contactId,
    config_owner_user_id: configOwnerUserId,
    send_at: sendAt.toISOString(),
    reason,
  })
}

const DEFAULT_OFF_HOURS_MESSAGE =
  'Recebemos seu contato! Vamos te responder assim que abrirmos, no próximo horário comercial.'

/**
 * Sends the off-hours ack (once per "wave" -- not on every message the
 * lead sends while we're closed) and queues a wake-up row so the real
 * AI reply fires automatically once business hours open, without a
 * human having to do anything.
 */
/**
 * True iff this conversation's channel is the account's SDR IA
 * dedicated number (sdr_ia_config.whatsapp_config_id) -- i.e. the
 * other party is a lead the SDR cold-contacted, not an inbound on the
 * regular support/lead channel.
 */
async function conversationIsFromSdrIa(
  db: SupabaseClient,
  accountId: string,
  conversationChannelId: string | null,
): Promise<boolean> {
  if (!conversationChannelId) return false
  const sdrConfig = await getSdrIaConfig(db, accountId)
  return !!sdrConfig?.whatsappConfigId && sdrConfig.whatsappConfigId === conversationChannelId
}

async function scheduleOffHoursReply(
  db: SupabaseClient,
  args: {
    accountId: string
    conversationId: string
    contactId: string
    configOwnerUserId: string
    config: AiConfig
  },
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId, config } = args

  const { data: existingPending } = await db
    .from('ai_pending_replies')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('status', 'pending')
    .maybeSingle()
  if (existingPending) return // already acked and queued for this off-hours wave

  const scheduledFor = nextBusinessHourStart({
    enabled: true,
    startHour: config.businessHoursStart,
    endHour: config.businessHoursEnd,
    timezone: config.businessHoursTimezone,
  })

  // Best-effort insert-first: if this races another inbound for the
  // same conversation, the UNIQUE(conversation_id) constraint makes
  // the loser's insert fail harmlessly -- and the loser then also
  // skips the ack send below, so we still never double-ack.
  const { error: insertErr } = await db.from('ai_pending_replies').insert({
    account_id: accountId,
    conversation_id: conversationId,
    contact_id: contactId,
    config_owner_user_id: configOwnerUserId,
    scheduled_for: scheduledFor.toISOString(),
  })
  if (insertErr) return // lost the race, or a real error -- either way, don't double-ack

  await engineSendText({
    accountId,
    userId: configOwnerUserId,
    conversationId,
    contactId,
    text: config.offHoursMessage?.trim() || DEFAULT_OFF_HOURS_MESSAGE,
    aiGenerated: true,
  })
}
