import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { resumePendingExecution, findOrCreateInternalRecipient } from '@/lib/automations/engine'
import type { AutomationContext } from '@/lib/automations/engine'
import {
  dispatchInboundToAiReply,
  scheduleFollowup,
  clampToBusinessHours,
} from '@/lib/ai/auto-reply'
import { loadAiConfig } from '@/lib/ai/config'
import { reconcileMeetingIntents } from '@/lib/ai/meeting-reconciliation'
import type { ReconcileMeetingIntentsResult } from '@/lib/ai/meeting-reconciliation'
import { engineSendText } from '@/lib/flows/meta-send'
import { loadTodayActivityRanking } from '@/lib/dashboard/queries'
import type { TodayActivityRankingRow } from '@/lib/dashboard/types'
import { resolveDefaultChannelForAccount } from '@/lib/whatsapp/resolve-channel'
import { sendUazapiText } from '@/lib/whatsapp/uazapi-api'
import { getSdrIaConfig } from '@/lib/sdr-ia/config'
import { findOrCreateConversationForChannel, sendSdrIaFirstContact, isSendSpacingSatisfied } from '@/lib/sdr-ia/send'
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write'
import { variantTagName } from '@/lib/sdr-ia/tags'
import { runSdrIaCadence, moveSdrDealStage } from '@/lib/sdr-ia/cadence'
import { displayNameFor } from '@/lib/sdr-ia/display-name'
import { verifyInstagramToken } from '@/lib/instagram/graph-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import { formatMeetingWhen } from '@/lib/ai/meeting-time'
import { buildStageEntryAlert } from '@/lib/deals/stage-alert-text'
import {
  formatLeadsDigest,
  formatSecondContactAlert,
  loadLeadsDigest,
  loadSecondContactDue,
} from '@/lib/dashboard/leads-digest'
import { parseEmailList, sendEmail } from '@/lib/email/resend'
import { runPartialLeadRecovery } from '@/lib/partial-lead-recovery'
import { runOffIcpPostDrain } from '@/lib/off-icp-followup'

/**
 * Drain due `automation_pending_executions` rows. Meant to be hit
 * on a schedule (Vercel Cron / external pinger) — requires a shared
 * secret via the `x-cron-secret` header to match
 * `AUTOMATION_CRON_SECRET`.
 *
 * The claim step (status = 'running') serves as a simple lock so
 * overlapping invocations don't double-process rows. Best-effort
 * only; expensive SELECT ... FOR UPDATE is avoided in favor of a
 * two-step UPDATE-by-id.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const admin = supabaseAdmin()
  const { data: due, error } = await admin
    .from('automation_pending_executions')
    .select('*')
    .eq('status', 'pending')
    .lte('run_at', new Date().toISOString())
    .order('run_at', { ascending: true })
    .limit(50)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // BUG (fixed 2026-08-20): this used to `return` here when there were
  // no due automation_pending_executions rows -- which is the common
  // case, since that table only holds paused/waiting automation steps.
  // That early return skipped every drain call below (AI off-hours
  // replies, meeting reminders, followups, reactivation, tasks) on
  // every cron tick where nothing happened to be mid-automation, which
  // in practice meant they almost never actually ran. Confirmed live:
  // a meeting's hour_before reminder sat with sent_at still null well
  // past its send_at.
  let processed = 0
  for (const row of due ?? []) {
    const { data: claim } = await admin
      .from('automation_pending_executions')
      .update({ status: 'running' })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle()
    if (!claim) continue

    await resumePendingExecution({
      id: row.id as string,
      automation_id: row.automation_id as string,
      // account_id is NOT NULL on automation_pending_executions
      // post-017; the engine uses it for tenant-scoped lookups.
      account_id: row.account_id as string,
      user_id: row.user_id as string,
      contact_id: (row.contact_id as string | null) ?? null,
      log_id: (row.log_id as string | null) ?? null,
      parent_step_id: (row.parent_step_id as string | null) ?? null,
      branch: (row.branch as 'yes' | 'no' | null) ?? null,
      next_step_position: row.next_step_position as number,
      context: (row.context as AutomationContext) ?? {},
    })
    processed++
  }

  const aiProcessed = await drainDueAiReplies(admin)
  const reactivationsSent = await drainDueReactivations(admin)
  const remindersProcessed = await drainDueMeetingReminders(admin)
  const followupsProcessed = await drainDueFollowups(admin)
  const reactivationsProcessed = await drainLostDealReactivation(admin)
  const tasksProcessed = await drainDueTasks(admin)
  const closeDateAlertsProcessed = await drainDueCloseDateAlerts(admin)
  const stageEntryNotificationsProcessed = await drainStageEntryNotifications(admin)
  const dailyDigestsSent = await drainDailyDigest(admin)
  const secondContactAlertsSent = await drainSecondContactAlert(admin)
  const sdrIaProcessed = await drainSdrIa(admin)
  const partialRecoverySent = await drainPartialLeadRecovery(admin)
  const offIcpPostsSent = await drainOffIcpPosts(admin)
  const instagramDisconnected = await checkInstagramConnections(admin)
  const meetingReconciliation = await reconcileMeetingIntentsOnce(admin)

  return NextResponse.json({
    processed,
    ai_processed: aiProcessed,
    conversation_reactivations_sent: reactivationsSent,
    reminders_processed: remindersProcessed,
    followups_processed: followupsProcessed,
    reactivations_processed: reactivationsProcessed,
    tasks_processed: tasksProcessed,
    close_date_alerts_processed: closeDateAlertsProcessed,
    stage_entry_notifications_processed: stageEntryNotificationsProcessed,
    daily_digests_sent: dailyDigestsSent,
    second_contact_alerts_sent: secondContactAlertsSent,
    sdr_ia_processed: sdrIaProcessed,
    partial_lead_recovery_sent: partialRecoverySent,
    off_icp_posts_sent: offIcpPostsSent,
    instagram_connections_disconnected: instagramDisconnected,
    meeting_reconciliation: meetingReconciliation,
  })
}

/**
 * Drains due `ai_pending_replies` rows (see migration 040) — leads who
 * messaged outside business hours and are waiting for the window to
 * open. Re-runs the normal dispatch path for each; since we're now
 * inside business hours by construction, the gate in auto-reply.ts
 * passes through and it generates + sends for real, picking up
 * whatever the lead said in the meantime (buildConversationContext
 * reads live).
 */
async function drainDueAiReplies(
  admin: ReturnType<typeof supabaseAdmin>,
): Promise<number> {
  const { data: due } = await admin
    .from('ai_pending_replies')
    .select('*')
    .eq('status', 'pending')
    .lte('scheduled_for', new Date().toISOString())
    .order('scheduled_for', { ascending: true })
    .limit(50)

  if (!due || due.length === 0) return 0

  let processed = 0
  for (const row of due) {
    const { data: claim } = await admin
      .from('ai_pending_replies')
      .update({ status: 'running' })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle()
    if (!claim) continue

    try {
      await dispatchInboundToAiReply({
        accountId: row.account_id as string,
        conversationId: row.conversation_id as string,
        contactId: row.contact_id as string,
        configOwnerUserId: row.config_owner_user_id as string,
      })
    } finally {
      // Always mark done, even on failure -- dispatchInboundToAiReply
      // never throws (it owns its own try/catch), but this table's
      // job is just "did we act on the wake-up", not "did it succeed".
      // Delete rather than keep 'done' rows around indefinitely.
      await admin.from('ai_pending_replies').delete().eq('id', row.id)
    }
    processed++
  }
  return processed
}

/**
 * Drains due `conversation_reactivations` rows (migration 073) — a
 * lead/gatekeeper gave a specific future time to resume ([[REACTIVATE:
 * ...]] sentinel) and that moment has arrived. Re-runs the normal
 * dispatch path, same as `drainDueAiReplies`: dispatchInboundToAiReply
 * re-checks eligibility (assigned agent, autoreply disabled) itself,
 * so a conversation a human already took over safely no-ops here
 * instead of an automated message butting in.
 */
async function drainDueReactivations(
  admin: ReturnType<typeof supabaseAdmin>,
): Promise<number> {
  const { data: due } = await admin
    .from('conversation_reactivations')
    .select('*')
    .eq('status', 'pending')
    .lte('send_at', new Date().toISOString())
    .order('send_at', { ascending: true })
    .limit(50)

  if (!due || due.length === 0) return 0

  let processed = 0
  for (const row of due) {
    const { data: claim } = await admin
      .from('conversation_reactivations')
      .update({ status: 'running' })
      .eq('id', row.id)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle()
    if (!claim) continue

    try {
      await dispatchInboundToAiReply({
        accountId: row.account_id as string,
        conversationId: row.conversation_id as string,
        contactId: row.contact_id as string,
        configOwnerUserId: row.config_owner_user_id as string,
      })
    } finally {
      // Same "did we act on it" semantics as ai_pending_replies —
      // delete rather than keep 'done' rows around indefinitely.
      await admin.from('conversation_reactivations').delete().eq('id', row.id)
    }
    processed++
  }
  return processed
}

const DAY_BEFORE_TEMPLATE = (name: string, when: string, link: string) =>
  `Oi${name ? `, ${name}` : ''}! Passando pra confirmar nossa reunião${
    when ? ` amanhã (${when})` : ' amanhã'
  }. Consegue comparecer?${link ? `\n\nLink da reunião: ${link}` : ''}`

const HOUR_BEFORE_TEMPLATE = (name: string, when: string, link: string) =>
  `Oi${name ? `, ${name}` : ''}! Nossa reunião é daqui a 1 hora${
    when ? ` (${when})` : ''
  }. Te vejo já já!${link ? `\n\nLink da reunião: ${link}` : ''}`

/**
 * Drains due `deal_meeting_reminders` rows (migration 042): sends the
 * day-before/hour-before attendance-confirmation text, and reopens the
 * conversation for the AI Agent (clears `ai_autoreply_disabled` and
 * any human assignment) so that if the lead says they can't make it,
 * the agent itself offers a new time and reschedules — instead of the
 * message just sitting in a human's queue. A human can always
 * reassign themselves if they want back in.
 */
async function drainDueMeetingReminders(
  admin: ReturnType<typeof supabaseAdmin>,
): Promise<number> {
  const { data: due } = await admin
    .from('deal_meeting_reminders')
    .select('*, deal:deals(meeting_scheduled_at, meeting_link), contact:contacts(name)')
    .is('sent_at', null)
    .lte('send_at', new Date().toISOString())
    .order('send_at', { ascending: true })
    .limit(50)

  if (!due || due.length === 0) return 0

  // Fuso de cada conta, pra mostrar a hora da reunião certa no lembrete.
  const accountIds = [...new Set(due.map((r) => r.account_id as string))]
  const { data: tzRows } = await admin
    .from('ai_configs')
    .select('account_id, business_hours_timezone')
    .in('account_id', accountIds)
  const tzByAccount = new Map<string, string | null>(
    (tzRows ?? []).map((c) => [c.account_id as string, (c.business_hours_timezone as string | null) ?? null]),
  )

  let processed = 0
  for (const row of due) {
    const { data: claim } = await admin
      .from('deal_meeting_reminders')
      .update({ sent_at: new Date().toISOString() })
      .eq('id', row.id)
      .is('sent_at', null)
      .select('id')
      .maybeSingle()
    if (!claim) continue

    const name = (row.contact as { name?: string } | null)?.name ?? ''
    const dealRow = row.deal as { meeting_scheduled_at?: string; meeting_link?: string } | null
    const meetingAt = dealRow?.meeting_scheduled_at
    const link = dealRow?.meeting_link ?? ''
    // Hora no fuso da conta (e não no do servidor, que é UTC).
    const when = formatMeetingWhen(meetingAt, tzByAccount.get(row.account_id as string))
    const text =
      row.kind === 'day_before'
        ? DAY_BEFORE_TEMPLATE(name, when, link)
        : HOUR_BEFORE_TEMPLATE(name, when, link)

    try {
      // Reopen the thread for the AI agent BEFORE sending, so an
      // immediate reply from the lead (common right after a reminder)
      // lands while the conversation is already eligible again.
      await admin
        .from('conversations')
        .update({ ai_autoreply_disabled: false, assigned_agent_id: null })
        .eq('id', row.conversation_id)

      await engineSendText({
        accountId: row.account_id as string,
        userId: row.config_owner_user_id as string,
        conversationId: row.conversation_id as string,
        contactId: row.contact_id as string,
        text,
        aiGenerated: true,
      })
    } catch (err) {
      console.error('[meeting reminder] send failed:', err)
    }
    processed++
  }
  return processed
}

const FOLLOWUP_TEMPLATE_1 = (name: string) =>
  `Oi${name ? `, ${name}` : ''}! Só passando pra saber se você viu minha última mensagem. Quando puder, me conta.`

const FOLLOWUP_TEMPLATE_2 = (name: string) =>
  `Oi de novo${name ? `, ${name}` : ''}! Ainda dá tempo de continuar nossa conversa, é só responder por aqui quando puder.`

/**
 * Drains due `conversation_followups` rows (migration 044): a lead
 * who went quiet mid-qualification gets a nudge. Any real inbound
 * message deletes the pending row outright (see the top of
 * dispatchInboundToAiReply), so this mostly just double-checks
 * eligibility hasn't changed via some other path (a human taking the
 * thread) before sending — belt and suspenders against races with the
 * inbound webhook, not the primary cancellation mechanism.
 */
async function drainDueFollowups(
  admin: ReturnType<typeof supabaseAdmin>,
): Promise<number> {
  const { data: due } = await admin
    .from('conversation_followups')
    .select('*, contact:contacts(name)')
    .is('sent_at', null)
    .lte('send_at', new Date().toISOString())
    .order('send_at', { ascending: true })
    .limit(50)

  if (!due || due.length === 0) return 0

  let processed = 0
  for (const row of due) {
    const { data: claim } = await admin
      .from('conversation_followups')
      .update({ sent_at: new Date().toISOString() })
      .eq('id', row.id)
      .is('sent_at', null)
      .select('id')
      .maybeSingle()
    if (!claim) continue

    try {
      const { data: conv } = await admin
        .from('conversations')
        .select('assigned_agent_id, ai_autoreply_disabled')
        .eq('id', row.conversation_id)
        .maybeSingle()
      if (!conv || conv.assigned_agent_id || conv.ai_autoreply_disabled) {
        processed++
        continue
      }

      const { count: repliedSince } = await admin
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', row.conversation_id)
        .eq('sender_type', 'customer')
        .gt('created_at', row.last_outbound_at as string)
      if ((repliedSince ?? 0) > 0) {
        processed++
        continue
      }

      const name = displayNameFor((row.contact as { name?: string } | null)?.name)
      const text = row.attempt === 1 ? FOLLOWUP_TEMPLATE_1(name) : FOLLOWUP_TEMPLATE_2(name)

      await engineSendText({
        accountId: row.account_id as string,
        userId: row.config_owner_user_id as string,
        conversationId: row.conversation_id as string,
        contactId: row.contact_id as string,
        text,
        aiGenerated: true,
      })

      if (row.attempt === 1) {
        const config = await loadAiConfig(admin, row.account_id as string, {
          requireActive: false,
        })
        const nextSendAt = config
          ? clampToBusinessHours(new Date(Date.now() + 24 * 60 * 60_000), config)
          : new Date(Date.now() + 24 * 60 * 60_000)
        await scheduleFollowup(admin, {
          accountId: row.account_id as string,
          conversationId: row.conversation_id as string,
          contactId: row.contact_id as string,
          configOwnerUserId: row.config_owner_user_id as string,
          attempt: 2,
          sendAt: nextSendAt,
          lastOutboundAt: new Date(),
        })
      }
      // attempt 2 with still no reply: no reschedule -- the system
      // stops trying on its own, per spec.
    } catch (err) {
      console.error('[conversation followup] send failed:', err)
    }
    processed++
  }
  return processed
}

const DEFAULT_REACTIVATION_TEMPLATE = (name: string) =>
  `Oi${name ? `, ${name}` : ''}! Faz um tempo que a gente não conversa. Ainda tem interesse em retomar? Se sim, é só me responder por aqui.`

/**
 * Re-engages deals marked "lost" a while ago -- one native, opt-in
 * mechanism any account can turn on (see migration 048), not a
 * Fuse-specific script.
 *
 * Scoped to deals that already have a `conversation_id`: only a
 * contact who's had a real WhatsApp thread before is eligible. A deal
 * that arrived via the public API bridge (a form, an ads sync) and
 * was lost without the lead ever messaging in has no conversation to
 * resume -- sending a first WhatsApp message to someone who's never
 * opened a thread is exactly the unsolicited business-initiated
 * pattern this account's number needs to avoid (see the ban-risk
 * discussion this session settled on for the site form's WhatsApp
 * button). This mirrors that same boundary automatically.
 */
async function drainLostDealReactivation(
  admin: ReturnType<typeof supabaseAdmin>,
): Promise<number> {
  const { data: configs } = await admin
    .from('ai_configs')
    .select('account_id, reactivation_days, reactivation_message')
    .eq('reactivation_enabled', true)

  if (!configs || configs.length === 0) return 0

  let processed = 0
  for (const cfg of configs) {
    const days = (cfg.reactivation_days as number | null) ?? 90
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60_000).toISOString()

    const { data: deals } = await admin
      .from('deals')
      .select('id, account_id, user_id, contact_id, conversation_id, contact:contacts(name)')
      .eq('account_id', cfg.account_id as string)
      .eq('status', 'lost')
      .not('conversation_id', 'is', null)
      .lte('closed_at', cutoff)
      .is('reactivation_sent_at', null)
      // Caps how many one account can trigger per cron tick -- a large
      // backlog the first time this is turned on drains gradually
      // across ticks instead of firing dozens of messages at once.
      .limit(20)

    if (!deals || deals.length === 0) continue

    for (const deal of deals) {
      const { data: claim } = await admin
        .from('deals')
        .update({ reactivation_sent_at: new Date().toISOString() })
        .eq('id', deal.id)
        .is('reactivation_sent_at', null)
        .select('id')
        .maybeSingle()
      if (!claim) continue

      try {
        const contact = Array.isArray(deal.contact) ? deal.contact[0] : deal.contact
        const name = (contact as { name?: string } | null)?.name ?? ''
        const template = (cfg.reactivation_message as string | null)?.trim()
        const text = template
          ? template.replace(/\{\{\s*nome\s*\}\}/gi, name)
          : DEFAULT_REACTIVATION_TEMPLATE(name)

        // Reopen for the AI agent so a reply picks the conversation
        // back up automatically, same as meeting reminders/followups.
        await admin
          .from('conversations')
          .update({ ai_autoreply_disabled: false, assigned_agent_id: null })
          .eq('id', deal.conversation_id as string)

        await engineSendText({
          accountId: deal.account_id as string,
          userId: deal.user_id as string,
          conversationId: deal.conversation_id as string,
          contactId: deal.contact_id as string,
          text,
          aiGenerated: true,
        })
      } catch (err) {
        console.error('[deal reactivation] send failed:', err)
      }
      processed++
    }
  }
  return processed
}

/**
 * Drains due `tasks` (migration 050) into a `task_due` row on the
 * existing `notifications` table -- reuses the unread-badge + realtime
 * subscription already built for conversation-assignment alerts (027)
 * instead of a new delivery path. A human's reminder, not something
 * the AI agent or a lead ever sees.
 */
async function drainDueTasks(admin: ReturnType<typeof supabaseAdmin>): Promise<number> {
  const { data: due } = await admin
    .from('tasks')
    .select('id, account_id, assigned_to, deal_id, contact_id, title, deal:deals(title)')
    .is('completed_at', null)
    .is('reminder_sent_at', null)
    .lte('due_at', new Date().toISOString())
    .order('due_at', { ascending: true })
    .limit(50)

  if (!due || due.length === 0) return 0

  let processed = 0
  for (const row of due) {
    const { data: claim } = await admin
      .from('tasks')
      .update({ reminder_sent_at: new Date().toISOString() })
      .eq('id', row.id)
      .is('reminder_sent_at', null)
      .select('id')
      .maybeSingle()
    if (!claim) continue

    try {
      const dealRow = Array.isArray(row.deal) ? row.deal[0] : row.deal
      const dealTitle = (dealRow as { title?: string } | null)?.title
      const body = dealTitle ? `${row.title as string} — ${dealTitle}` : (row.title as string)

      await admin.from('notifications').insert({
        account_id: row.account_id,
        user_id: row.assigned_to,
        type: 'task_due',
        deal_id: row.deal_id,
        contact_id: row.contact_id,
        title: 'Tarefa vencendo',
        body,
      })
    } catch (err) {
      console.error('[task reminder] notify failed:', err)
    }
    processed++
  }
  return processed
}

/**
 * Drains open deals (migration 052) whose `expected_close_date` has
 * arrived or passed into a `deal_close_due` notification -- "time to
 * close this" the day it's due, "this is overdue" every day after
 * until someone changes the date or moves the deal to won/lost.
 * `expected_close_date` is a plain DATE (no timezone), so "due" is
 * evaluated against the cron server's own UTC date, same
 * best-effort precision as the rest of this file's day-level checks.
 * Notifies `assigned_to` when set, falling back to the deal's
 * creator (`user_id`) otherwise -- mirrors who a human would actually
 * expect to hear about it.
 */
async function drainDueCloseDateAlerts(
  admin: ReturnType<typeof supabaseAdmin>,
): Promise<number> {
  const today = new Date().toISOString().slice(0, 10)

  const { data: due } = await admin
    .from('deals')
    .select('id, account_id, user_id, assigned_to, contact_id, title, expected_close_date')
    .eq('status', 'open')
    .lte('expected_close_date', today)
    .is('close_date_alert_sent_at', null)
    .order('expected_close_date', { ascending: true })
    .limit(50)

  if (!due || due.length === 0) return 0

  let processed = 0
  for (const row of due) {
    const { data: claim } = await admin
      .from('deals')
      .update({ close_date_alert_sent_at: new Date().toISOString() })
      .eq('id', row.id)
      .is('close_date_alert_sent_at', null)
      .select('id')
      .maybeSingle()
    if (!claim) continue

    try {
      const isOverdue = (row.expected_close_date as string) < today
      const body = isOverdue
        ? `${row.title as string} — data de fechamento passou (${row.expected_close_date as string})`
        : `${row.title as string} — data de fechamento é hoje`

      await admin.from('notifications').insert({
        account_id: row.account_id,
        user_id: (row.assigned_to as string | null) ?? row.user_id,
        type: 'deal_close_due',
        deal_id: row.id,
        contact_id: row.contact_id,
        title: isOverdue ? 'Fechamento atrasado' : 'Fechar hoje',
        body,
      })
    } catch (err) {
      console.error('[deal close date alert] notify failed:', err)
    }
    processed++
  }
  return processed
}

/**
 * Drains open deals that just entered a stage with `notify_phone` set
 * (migration 061) — sends a WhatsApp alert to every comma-separated
 * number configured on that stage (e.g. every connected salesperson's
 * own number, "avisar todo mundo quando cair um lead novo"). No
 * automation trigger exists for "a deal reached stage X" (every
 * existing trigger is message/conversation-centric), so this is its
 * own dedicated drain rather than routed through the automations
 * engine.
 *
 * Dedupe compares `stage_notify_sent_at` against `stage_entered_at`
 * (migration 056) instead of nulling it out on every stage change — a
 * deal that later re-enters the same notify-configured stage
 * re-arms the alert on its own the moment `stage_entered_at` moves
 * past the last `stage_notify_sent_at`, no extra reset trigger
 * needed. The claim re-checks `stage_entered_at` hasn't moved again
 * since we read it, so a deal dragged twice in quick succession can't
 * double-send.
 */
async function drainStageEntryNotifications(
  admin: ReturnType<typeof supabaseAdmin>,
): Promise<number> {
  const { data: stages } = await admin
    .from('pipeline_stages')
    .select('id, name, notify_phone, notify_emails, stage_role')
    .or('notify_phone.not.is.null,notify_emails.not.is.null')

  if (!stages || stages.length === 0) return 0

  let processed = 0
  for (const stage of stages) {
    const phones = ((stage.notify_phone as string) ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
    const emails = parseEmailList(stage.notify_emails as string | null)
    if (phones.length === 0 && emails.length === 0) continue

    const { data: deals } = await admin
      .from('deals')
      .select(
        'id, account_id, user_id, contact_id, title, notes, meeting_scheduled_at, meeting_link, stage_entered_at, stage_notify_sent_at, contact:contacts(name, phone)',
      )
      .eq('stage_id', stage.id as string)
      .eq('status', 'open')
      // Os que entraram agora primeiro. Antes era `.limit(20)` SEM ordem: numa etapa
      // com mais de 20 negócios abertos (ex.: Novo Lead, 74) a consulta devolvia
      // sempre os mesmos 20, todos já avisados, e um lead novo nunca era avisado
      // (bug real achado em 03/12/2026). O limite maior só protege o envio em
      // lote; quem acabou de entrar sempre cai dentro dele.
      .order('stage_entered_at', { ascending: false })
      .limit(100)

    if (!deals || deals.length === 0) continue

    for (const deal of deals) {
      const sentAt = deal.stage_notify_sent_at as string | null
      const enteredAt = deal.stage_entered_at as string
      if (sentAt && sentAt >= enteredAt) continue // already notified for this stage entry

      const { data: claim } = await admin
        .from('deals')
        .update({ stage_notify_sent_at: new Date().toISOString() })
        .eq('id', deal.id)
        .eq('stage_entered_at', enteredAt)
        .select('id')
        .maybeSingle()
      if (!claim) continue

      const contact = Array.isArray(deal.contact) ? deal.contact[0] : deal.contact
      const contactName = (contact as { name?: string } | null)?.name || (deal.title as string)
      // Fuso da conta, pra a hora da reunião sair certa no aviso.
      const { data: tzRow } = await admin
        .from('ai_configs')
        .select('business_hours_timezone')
        .eq('account_id', deal.account_id as string)
        .maybeSingle()
      const text = buildStageEntryAlert({
        stageName: stage.name as string,
        stageRole: (stage.stage_role as string | null) ?? null,
        contactName,
        contactPhone: (contact as { phone?: string } | null)?.phone ?? null,
        dealTitle: (deal.title as string) ?? contactName,
        meetingAt: (deal.meeting_scheduled_at as string | null) ?? null,
        meetingLink: (deal.meeting_link as string | null) ?? null,
        notes: (deal.notes as string | null) ?? null,
        timeZone: (tzRow?.business_hours_timezone as string | null) ?? null,
      })

      for (const phone of phones) {
        try {
          const recipient = await findOrCreateInternalRecipient(
            admin,
            deal.account_id as string,
            deal.user_id as string,
            phone,
          )
          if (!recipient) continue
          await engineSendText({
            accountId: deal.account_id as string,
            userId: deal.user_id as string,
            conversationId: recipient.conversationId,
            contactId: recipient.contactId,
            text,
            aiGenerated: false,
          })
        } catch (err) {
          console.error('[stage entry notify] send failed:', phone, err)
        }
      }
      if (emails.length > 0) {
        const r = await sendEmail({
          to: emails,
          subject: text.split('\n')[0].slice(0, 120),
          text,
        })
        if (!r.ok) console.error('[stage entry notify] email failed:', r.error)
      }
      processed++
    }
  }
  return processed
}

/**
 * Recuperação de lead parcial (formulário do site que parou antes de
 * escolher horário). Opt-in por conta: accounts.feature_flags
 * .partial_lead_recovery = true. Ver lib/partial-lead-recovery.ts.
 */
async function drainPartialLeadRecovery(admin: ReturnType<typeof supabaseAdmin>): Promise<number> {
  const { data: accounts } = await admin
    .from('accounts')
    .select('id, owner_user_id')
    .eq('feature_flags->>partial_lead_recovery', 'true')
  let sent = 0
  for (const account of accounts ?? []) {
    try {
      const didSend = await runPartialLeadRecovery(admin, {
        accountId: account.id as string,
        ownerUserId: account.owner_user_id as string,
        now: new Date(),
      })
      if (didSend) sent++
    } catch (err) {
      console.error('[partial-lead-recovery] pass failed:', account.id, err)
    }
  }
  return sent
}

/** 2ª mensagem (post do Instagram) para leads fora do perfil, ~5 min após o encerramento. */
async function drainOffIcpPosts(admin: ReturnType<typeof supabaseAdmin>): Promise<number> {
  const { data: accounts } = await admin.from('accounts').select('id, owner_user_id')
  let sent = 0
  for (const account of accounts ?? []) {
    try {
      sent += await runOffIcpPostDrain(admin, {
        accountId: account.id as string,
        ownerUserId: account.owner_user_id as string,
        now: new Date(),
      })
    } catch (err) {
      console.error('[off-icp-followup] pass failed:', account.id, err)
    }
  }
  return sent
}

/** `YYYY-MM-DD` and current hour (0-23), both in America/Sao_Paulo —
 *  the digest's send time ("18h") and its "one per day" dedup key are
 *  both anchored to that timezone regardless of where the server runs. */
function brazilTodayAndHour(): { today: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(new Date())
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00'
  return {
    today: `${get('year')}-${get('month')}-${get('day')}`,
    // Intl can format midnight as "24" with hour12: false in some
    // environments — normalize so the >= 18 check below is never
    // fooled into thinking it's still "before 18h".
    hour: Number(get('hour')) % 24,
  }
}

function formatDigestSection(
  title: string,
  rows: TodayActivityRankingRow[],
  metric: keyof Omit<TodayActivityRankingRow, 'userId' | 'name'>,
): string {
  const ranked = rows.filter((r) => r[metric] > 0).sort((a, b) => b[metric] - a[metric])
  if (ranked.length === 0) return `*${title}*\nNinguém ainda.`
  const lines = ranked.map((r, i) => `${i + 1}. ${r.name} — ${r[metric]}`)
  return `*${title}*\n${lines.join('\n')}`
}

/**
 * Sends the daily WhatsApp activity digest (migration 065) once per
 * account per calendar day, after 18:00 America/Sao_Paulo. The 5-minute
 * cron poll means this can run up to ~12 times between 18:00 and
 * midnight before `daily_digest_last_sent_date` gets claimed on the
 * first due run — the claim below (conditional UPDATE + confirm via
 * the returned row) is what keeps that from sending N times.
 */
async function drainDailyDigest(admin: ReturnType<typeof supabaseAdmin>): Promise<number> {
  const { today, hour } = brazilTodayAndHour()
  if (hour < 18) return 0

  const { data: accounts } = await admin
    .from('accounts')
    .select('id, owner_user_id, daily_digest_phones, daily_digest_group_jid, daily_digest_last_sent_date, feature_flags')
    .eq('daily_digest_enabled', true)

  if (!accounts || accounts.length === 0) return 0

  let sent = 0
  for (const account of accounts) {
    const lastSent = account.daily_digest_last_sent_date as string | null
    if (lastSent === today) continue // already sent today

    const phones = ((account.daily_digest_phones as string) ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
    const groupJid = account.daily_digest_group_jid as string | null
    if (phones.length === 0 && !groupJid) continue

    // Claim: only proceeds if this run is the first to flip the date
    // for today (the .or() also matches accounts that have never sent
    // one, where the column is still null).
    const { data: claim } = await admin
      .from('accounts')
      .update({ daily_digest_last_sent_date: today })
      .eq('id', account.id)
      .or(`daily_digest_last_sent_date.is.null,daily_digest_last_sent_date.neq.${today}`)
      .select('id')
      .maybeSingle()
    if (!claim) continue

    try {
      const accountId = account.id as string
      const ownerUserId = account.owner_user_id as string
      // Contas com feature_flags.daily_digest_format = 'leads' recebem o resumo
      // de leads (quantos chegaram, quem ainda não foi contatado, consultas
      // agendadas) em vez do ranking por vendedor.
      const flags = (account.feature_flags ?? {}) as Record<string, unknown>
      const leadsFormat = flags.daily_digest_format === 'leads'
      const [dayRows, monthRows] = leadsFormat
        ? [[], []]
        : await Promise.all([
            loadTodayActivityRanking(admin, accountId, 'today'),
            loadTodayActivityRanking(admin, accountId, 'month'),
          ])

      const [dd, mm, yyyy] = [today.slice(8, 10), today.slice(5, 7), today.slice(0, 4)]
      const text = leadsFormat
        ? formatLeadsDigest({
            title:
              typeof flags.daily_digest_title === 'string' && flags.daily_digest_title.trim()
                ? flags.daily_digest_title.trim()
                : 'Resumo do dia',
            ymd: today,
            data: await loadLeadsDigest(
              admin,
              accountId,
              today,
              new Date(),
              undefined,
              typeof flags.second_contact_after_days === 'number' && flags.second_contact_after_days > 0
                ? flags.second_contact_after_days
                : 3,
            ),
          })
        : [
        `📊 *Resumo do dia — ${dd}/${mm}/${yyyy}*`,
        '',
        formatDigestSection('1º contato hoje', dayRows, 'firstContacts'),
        '',
        formatDigestSection('Follow-up hoje', dayRows, 'followUps'),
        '',
        formatDigestSection('Fechados hoje', dayRows, 'dealsClosed'),
        '',
        `📅 *Acumulado no mês*`,
        formatDigestSection('1º contato', monthRows, 'firstContacts'),
        '',
        formatDigestSection('Follow-up', monthRows, 'followUps'),
        '',
        formatDigestSection('Fechados', monthRows, 'dealsClosed'),
      ].join('\n')

      for (const phone of phones) {
        try {
          const recipient = await findOrCreateInternalRecipient(admin, accountId, ownerUserId, phone)
          if (!recipient) continue
          await engineSendText({
            accountId,
            userId: ownerUserId,
            conversationId: recipient.conversationId,
            contactId: recipient.contactId,
            text,
            aiGenerated: false,
          })
        } catch (err) {
          console.error('[daily digest] send failed:', phone, err)
        }
      }

      // A WhatsApp group isn't a `contacts` row — sending to one goes
      // straight to the provider with the raw group JID (never through
      // sanitizePhoneForMeta, which would strip the "@g.us" suffix a
      // group id needs). UAZAPI-only; `resolveDefaultChannelForAccount`
      // returns undefined credentials for a Meta channel and this is
      // just skipped.
      if (groupJid) {
        try {
          const channel = await resolveDefaultChannelForAccount(admin, accountId)
          if (channel?.provider === 'uazapi' && channel.uazapiBaseUrl && channel.uazapiInstanceToken) {
            await sendUazapiText({
              baseUrl: channel.uazapiBaseUrl,
              instanceToken: channel.uazapiInstanceToken,
              to: groupJid,
              text,
            })
          }
        } catch (err) {
          console.error('[daily digest] group send failed:', groupJid, err)
        }
      }
      sent++
    } catch (err) {
      console.error('[daily digest] failed for account:', account.id, err)
    }
  }
  return sent
}

/**
 * Aviso da manhã (a partir das 9h, America/Sao_Paulo): leads de tráfego pago
 * em "Primeiro Contato" que completaram o prazo do 2º contato (padrão 3 dias
 * desde a entrada). Só contas com feature_flags.second_contact_alert = true,
 * enviado para os mesmos telefones/grupo do resumo diário, uma vez por dia
 * (coluna second_contact_alert_last_sent_date, migration 092). Não envia nada
 * quando não há ninguém vencido. Nunca derruba o cron.
 */
async function drainSecondContactAlert(admin: ReturnType<typeof supabaseAdmin>): Promise<number> {
  const { today, hour } = brazilTodayAndHour()
  if (hour < 9 || hour >= 18) return 0
  try {
    const { data: accounts, error } = await admin
      .from('accounts')
      .select('id, owner_user_id, daily_digest_phones, daily_digest_group_jid, second_contact_alert_last_sent_date, feature_flags')
    if (error || !accounts) return 0

    let sent = 0
    for (const account of accounts) {
      const flags = (account.feature_flags ?? {}) as Record<string, unknown>
      if (flags.second_contact_alert !== true) continue
      if ((account.second_contact_alert_last_sent_date as string | null) === today) continue

      const phones = ((account.daily_digest_phones as string) ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
      const groupJid = account.daily_digest_group_jid as string | null
      if (phones.length === 0 && !groupJid) continue

      const accountId = account.id as string
      const days =
        typeof flags.second_contact_after_days === 'number' && flags.second_contact_after_days > 0
          ? flags.second_contact_after_days
          : 3
      const leads = await loadSecondContactDue(admin, accountId, today, new Date(), days)

      // Marca o dia como tratado mesmo sem ninguém vencido, para não refazer a consulta a cada 5 min.
      const { data: claim } = await admin
        .from('accounts')
        .update({ second_contact_alert_last_sent_date: today })
        .eq('id', accountId)
        .or(`second_contact_alert_last_sent_date.is.null,second_contact_alert_last_sent_date.neq.${today}`)
        .select('id')
        .maybeSingle()
      if (!claim || leads.length === 0) continue

      const title =
        typeof flags.daily_digest_title === 'string' && flags.daily_digest_title.trim()
          ? flags.daily_digest_title.trim().replace(/^Resumo do dia\s*[—-]\s*/i, '')
          : 'Resumo'
      const text = formatSecondContactAlert({ title, ymd: today, days, leads })
      const ownerUserId = account.owner_user_id as string

      for (const phone of phones) {
        try {
          const recipient = await findOrCreateInternalRecipient(admin, accountId, ownerUserId, phone)
          if (!recipient) continue
          await engineSendText({
            accountId,
            userId: ownerUserId,
            conversationId: recipient.conversationId,
            contactId: recipient.contactId,
            text,
            aiGenerated: false,
          })
        } catch (err) {
          console.error('[second contact alert] send failed:', phone, err)
        }
      }
      if (groupJid) {
        try {
          const channel = await resolveDefaultChannelForAccount(admin, accountId)
          if (channel?.provider === 'uazapi' && channel.uazapiBaseUrl && channel.uazapiInstanceToken) {
            await sendUazapiText({
              baseUrl: channel.uazapiBaseUrl,
              instanceToken: channel.uazapiInstanceToken,
              to: groupJid,
              text,
            })
          }
        } catch (err) {
          console.error('[second contact alert] group send failed:', groupJid, err)
        }
      }
      sent++
    }
    return sent
  } catch (err) {
    console.error('[second contact alert] failed:', err)
    return 0
  }
}

/**
 * Sends SDR IA first-contact messages for every account with both
 * accounts.sdr_ia_enabled AND sdr_ia_config.enabled true, respecting
 * each account's configured business hours and daily cap. Runs on
 * every cron tick (unlike the daily digest, this has no "once per
 * day" claim — each account's `sent_today`/`last_sent_date`
 * (migration 071) track real per-day volume, incremented atomically
 * per successful send via the `sdr_ia_register_sent` RPC — not a
 * per-tick counter.
 */
async function drainSdrIa(admin: ReturnType<typeof supabaseAdmin>): Promise<number> {
  const { today, hour } = brazilTodayAndHour()

  const { data: accounts } = await admin
    .from('accounts')
    .select('id, owner_user_id')
    .eq('sdr_ia_enabled', true)

  if (!accounts || accounts.length === 0) return 0

  let sent = 0
  for (const account of accounts) {
    const accountId = account.id as string
    const ownerUserId = account.owner_user_id as string

    const config = await getSdrIaConfig(admin, accountId)
    if (!config || !config.enabled) continue
    if (hour < config.hoursStart || hour >= config.hoursEnd) continue
    if (!config.leadTagId || !config.contactedTagId || !config.whatsappConfigId) continue

    const sentToday = config.lastSentDate === today ? config.sentToday : 0
    const remaining = config.dailyCap - sentToday
    const sendAllowed = remaining > 0 && isSendSpacingSatisfied(config.lastSentAt, new Date())

    // Follow-ups of leads already contacted come BEFORE fresh leads: msg2
    // after 2 days of silence, msg3 after 6 more, then exhausted. They
    // share the daily cap and the spacing with first contacts (same
    // number, same ban risk). Exhausting silent leads sends nothing, so
    // it runs even when the cap is spent.
    try {
      const cadenceSent = await runSdrIaCadence(admin, {
        accountId,
        ownerUserId,
        config,
        now: new Date(),
        sendAllowed,
      })
      if (cadenceSent) {
        sent++
        await admin.rpc('sdr_ia_register_sent', { p_account_id: accountId, p_today: today })
        continue
      }
    } catch (err) {
      console.error('[sdr-ia] cadence pass failed:', accountId, err)
    }
    if (!sendAllowed) continue

    // One candidate per tick, never the whole remaining cap — this is
    // what actually spaces the day's sends out (isSendSpacingSatisfied
    // above is what stops a later tick from sending again too soon).
    const { data: candidates } = await admin.rpc('sdr_ia_next_candidates', {
      p_account_id: accountId,
      p_lead_tag_id: config.leadTagId,
      p_contacted_tag_id: config.contactedTagId,
      p_exclusion_tag_id: config.exclusionTagId,
      p_eligible_stage_ids: config.eligibleStageIds.length ? config.eligibleStageIds : null,
      p_limit: 1,
    })

    for (const candidate of candidates ?? []) {
      const contactId = candidate.contact_id as string

      // Claim BEFORE sending: the unique constraint on
      // contact_tags(contact_id, tag_id) is the atomic lock. The RPC's
      // exclusion check above is a plain SELECT, not a lock, so two
      // overlapping cron invocations (no infra-level overlap guard on
      // this endpoint) can both fetch the same untagged candidate.
      // Whichever call's addContactTagIfAbsent lands first wins the
      // claim; the loser sees `false` and must skip the send entirely
      // to avoid a duplicate WhatsApp message to the same lead. This
      // is the expected/normal skip path under concurrent runs, not an
      // error.
      let claimed: boolean
      try {
        claimed = await addContactTagIfAbsent(admin, {
          accountId,
          contactId,
          tagId: config.contactedTagId,
        })
      } catch (err) {
        console.error('[sdr-ia] failed to claim candidate (tag write):', contactId, err)
        continue
      }
      if (!claimed) continue // already claimed by another run — skip, don't send

      try {
        const conversationId = await findOrCreateConversationForChannel(
          admin,
          accountId,
          ownerUserId,
          contactId,
          config.whatsappConfigId,
        )
        const { variantIndex } = await sendSdrIaFirstContact(admin, {
          accountId,
          userId: ownerUserId,
          contactId,
          conversationId,
          config,
        })

        if (variantIndex !== null) {
          const variantName = variantTagName(variantIndex + 1)
          const { data: variantTag } = await admin
            .from('tags')
            .select('id')
            .eq('account_id', accountId)
            .ilike('name', variantName)
            .maybeSingle()
          if (variantTag) {
            await addContactTagIfAbsent(admin, { accountId, contactId, tagId: variantTag.id as string })
          }
        }
        sent++
        await admin.rpc('sdr_ia_register_sent', { p_account_id: accountId, p_today: today })
        try {
          await moveSdrDealStage(admin, accountId, contactId, 'Primeiro Contato')
        } catch (err) {
          console.error('[sdr-ia] could not move deal to Primeiro Contato:', contactId, err)
        }
      } catch (err) {
        // The contact is already tagged as contacted (claimed above)
        // but the send itself failed here -- intentionally NOT
        // un-tagging: a send that times out client-side may still have
        // gone through provider-side, and un-tagging risks a retry
        // double-sending a message that already landed. Treat this as
        // a missed contact to investigate manually, not a retryable
        // failure.
        console.error(
          '[sdr-ia] contact was tagged as contacted but message may not have sent:',
          contactId,
          err,
        )
      }
    }
  }

  return sent
}

/**
 * Periodic health check for Instagram connections (migration 075).
 * Instagram Page tokens don't have a push-based revocation signal, so
 * this is the only way to detect "the client removed FuseHub's access
 * on Meta's side" before the next webhook silently goes nowhere.
 */
async function checkInstagramConnections(admin: ReturnType<typeof supabaseAdmin>): Promise<number> {
  const { data: configs, error } = await admin
    .from('instagram_config')
    .select('id, ig_user_id, access_token')
    .eq('status', 'connected')

  if (error || !configs) {
    console.error('[cron] failed to load instagram_config for health check:', error)
    return 0
  }

  let disconnected = 0
  for (const config of configs) {
    let stillValid: boolean
    try {
      stillValid = await verifyInstagramToken({
        igUserId: config.ig_user_id,
        pageAccessToken: decrypt(config.access_token),
      })
    } catch (err) {
      console.error('[cron] instagram token verification threw for', config.id, err)
      stillValid = false
    }
    if (!stillValid) {
      await admin.from('instagram_config').update({ status: 'disconnected' }).eq('id', config.id)
      disconnected++
    }
  }
  return disconnected
}

/**
 * Runs `reconcileMeetingIntents` (migration 082) once per calendar day
 * (America/Sao_Paulo), via a single fixed row on the generic
 * `cron_job_state` table -- this job scans every account in one pass,
 * so unlike `drainDailyDigest` (one claim column per account row)
 * there's no natural per-account row to claim against; `cron_job_state`
 * exists precisely for jobs like this one.
 *
 * Claim pattern mirrors `drainDailyDigest`'s real one: SELECT the
 * current state first, and only THEN perform a conditional UPDATE
 * that can succeed for just one concurrent caller -- never write the
 * claim before checking, which would make it impossible to tell
 * "did I just claim it" from "someone already ran it today" (the
 * naive upsert-first ordering a few people take this shortcut with).
 * The one wrinkle `drainDailyDigest` doesn't have: the row for this
 * job may not exist yet the very first time this ever runs (no
 * migration seeds it), so that case claims via an INSERT instead --
 * which is just as atomic, since a second concurrent INSERT for the
 * same `job_name` PK fails with a conflict instead of double-claiming.
 *
 * Gated to a fixed 09h-18h America/Sao_Paulo window, same spirit as
 * `drainDailyDigest`'s `hour < 18` and `drainSdrIa`'s configured
 * hours -- this job can send real WhatsApp messages to leads (the
 * stale-reschedule text directly, and the Meet link + clinic-info
 * follow-up indirectly via a successful retry), so it shouldn't claim
 * the day and fire at 00h05 just because that's when the cron first
 * ticks past midnight. A per-account business-hours check (like
 * `ensureMeetingScheduled` itself threads through) would be more
 * correct, but this job scans every account in one pass with no
 * single `businessHoursTimezone` to key off before loading each
 * one's config -- a fixed window is enough here, intentionally not
 * over-built for this task.
 */
export async function reconcileMeetingIntentsOnce(
  admin: ReturnType<typeof supabaseAdmin>,
): Promise<ReconcileMeetingIntentsResult | null> {
  const { today, hour } = brazilTodayAndHour()
  if (hour < 9 || hour >= 18) return null

  const { data: state } = await admin
    .from('cron_job_state')
    .select('last_run_date')
    .eq('job_name', 'reconcile_meeting_intents')
    .maybeSingle()

  if (state?.last_run_date === today) return null // já rodou hoje

  let claimed: boolean
  if (!state) {
    // Primeira vez que esta linha é tocada -- INSERT falha com
    // conflito de PK (job_name) se outra invocação concorrente
    // chegar primeiro, que é exatamente o comportamento de claim que
    // queremos aqui.
    const { error: insertError } = await admin
      .from('cron_job_state')
      .insert({ job_name: 'reconcile_meeting_intents', last_run_date: today })
    claimed = !insertError
  } else {
    // Mesmo padrão de drainDailyDigest: UPDATE condicional que só
    // "ganha" pra quem chegar primeiro a virar a data de hoje -- o
    // .or() também cobre last_run_date ainda null (não deveria
    // acontecer dado o branch acima, mas é inofensivo contemplar).
    const { data: claim } = await admin
      .from('cron_job_state')
      .update({ last_run_date: today })
      .eq('job_name', 'reconcile_meeting_intents')
      .or(`last_run_date.is.null,last_run_date.neq.${today}`)
      .select('job_name')
      .maybeSingle()
    claimed = Boolean(claim)
  }
  if (!claimed) return null

  return reconcileMeetingIntents(admin)
}
