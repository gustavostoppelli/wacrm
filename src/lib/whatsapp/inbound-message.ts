// ============================================================
// Provider-agnostic inbound-message processing.
//
// Both the Meta webhook (`/api/whatsapp/webhook`) and the UAZAPI
// webhook (`/api/uazapi/webhook`) receive completely different wire
// formats, but once a message is parsed into a `NormalizedInboundMessage`
// the rest of the pipeline — contact/conversation find-or-create,
// persisting the message, reopening a closed thread, flagging a
// broadcast reply, and dispatching Flows/automations/AI-auto-reply/the
// public webhook — is identical. This module owns that shared half so
// neither webhook route re-implements it.
//
// Extracted from the Meta webhook route (which used to inline all of
// this in `processMessage`) when UAZAPI support was added — the Meta
// route's `processMessage` is now a thin adapter that parses Meta's
// payload shape and calls `processInboundMessage` here.
// ============================================================

import { matchesAdMessageMarker, readAdMessageMarkers } from './ad-message-markers'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { resolvePipelineAndStage, DealError } from '@/lib/api/v1/deals'
import { looksLikePhoneNumber } from '@/lib/whatsapp/phone-utils'
import type { ContentType } from '@/types'

export interface NormalizedInboundMessage {
  accountId: string
  /** Sender-of-record for NOT NULL user_id FKs (contacts, conversations). */
  configOwnerUserId: string
  /** Which whatsapp_config row this arrived on (migration 037). */
  channelId: string
  senderPhone: string
  senderName: string
  /** Provider's own message id — stored in messages.message_id. */
  externalMessageId: string
  timestamp: Date
  contentType: ContentType
  contentText: string | null
  mediaUrl: string | null
  interactiveReplyId: string | null
  /** External id of the message this one swipe-replies/quotes, if any. */
  replyToExternalMessageId: string | null
  /** Set only for reaction events — every other content field is ignored. */
  reaction: { emoji: string; targetExternalMessageId: string } | null
  /**
   * Set when this message carries Meta's `referral` object — i.e. it's
   * the opening message of a Click-to-WhatsApp (or ad "Send message")
   * conversation. `null`/omitted for everything else, including every
   * message from providers (UAZAPI) that don't relay this. Only ever
   * used on the *first* inbound message of a conversation — Meta only
   * attaches it there, and `ensureDealForContact` only fires once per
   * contact (no existing open deal), so a later message with no
   * referral never overwrites an attribution already recorded.
   */
  adReferral?: {
    adId: string | null
    ctwaClid: string | null
    headline: string | null
    sourceUrl: string | null
    /** Best-effort Graph API lookup (see resolveAdNameCached in the
     *  Meta webhook route) — human-readable ad name, e.g. "IMG 6".
     *  `null` when the lookup token lacks `ads_read` or the call
     *  otherwise failed; every other field above still applies. */
    resolvedName: string | null
  } | null
}

export interface InboundDispatchResult {
  conversationId: string
  contactId: string
}

/**
 * A message the provider reports as sent BY the connected number, but
 * NOT through this CRM's own send path (that path already writes its
 * own `messages` row directly — see send-message.ts — and UAZAPI is
 * configured with `excludeMessages: ['wasSentByApi']` so it never even
 * echoes those back here). What's left arriving here with `fromMe`
 * true is a rep messaging a lead manually from their own phone's
 * native WhatsApp app instead of through the CRM's composer — see
 * [[feedback_alertar_mudancas_pipeline_leads]] for why reps are given
 * their own connected number in the first place. Without capturing
 * these, only the first CRM-sent message of a conversation would ever
 * show up in the Inbox; everything the rep types afterward from their
 * phone would silently vanish for every other viewer of the account.
 */
export interface NormalizedOutboundEchoMessage {
  accountId: string
  configOwnerUserId: string
  channelId: string
  /** The lead's phone — for a `fromMe` event the provider's `sender`
   *  field is the connected number itself, not the counterparty, so
   *  callers must resolve this from the chat id instead. */
  counterpartyPhone: string
  counterpartyName: string
  externalMessageId: string
  timestamp: Date
  contentType: ContentType
  contentText: string | null
  mediaUrl: string | null
}

// The messages.content_type CHECK constraint (migration 001 + 010) only
// allows these values — a provider's own type must map onto this set
// before the insert, or it fails with a constraint error.
const ALLOWED_CONTENT_TYPES = new Set<ContentType>([
  'text', 'image', 'document', 'audio', 'video', 'location', 'template', 'interactive',
])

/**
 * Find or create the contact + conversation for a normalized inbound
 * message, persist it, and fan out to every downstream consumer
 * (Flows, automations, AI auto-reply, the public webhook). Returns
 * `null` on an unrecoverable DB failure (already logged) — callers
 * should just drop the message, matching the pre-extraction behaviour.
 */
export async function processInboundMessage(
  msg: NormalizedInboundMessage
): Promise<InboundDispatchResult | null> {
  const db = supabaseAdmin()

  const contactOutcome = await findOrCreateContact(
    msg.accountId,
    msg.configOwnerUserId,
    msg.senderPhone,
    msg.senderName
  )
  if (!contactOutcome) return null
  const contactRecord = contactOutcome.contact

  const convResult = await findOrCreateConversation(
    msg.accountId,
    msg.configOwnerUserId,
    contactRecord.id,
    msg.channelId
  )
  if (!convResult) return null
  const conversation = convResult.conversation

  if (convResult.created) {
    await dispatchWebhookEvent(db, msg.accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  // Reactions short-circuit here — they aren't messages, never bump
  // unread_count, never update last_message_text. Deal creation still
  // runs for them (native fallback, see ensureDealForContact below) since
  // they don't go through the keyword-match automations a real text
  // message does.
  if (msg.reaction) {
    await ensureDealForContact(
      msg.accountId,
      msg.configOwnerUserId,
      contactRecord.id,
      conversation.id,
      contactRecord.name || msg.senderPhone,
      msg.senderPhone,
      msg.adReferral ?? null,
    )
    await handleReaction(msg.reaction, conversation.id, contactRecord.id)
    return { conversationId: conversation.id, contactId: contactRecord.id }
  }

  let replyToInternalId: string | null = null
  if (msg.replyToExternalMessageId) {
    replyToInternalId = await lookupInternalIdByExternalId(
      msg.replyToExternalMessageId,
      conversation.id
    )
    if (!replyToInternalId) {
      console.warn(
        '[inbound-message] reply context parent not found:',
        msg.replyToExternalMessageId
      )
    }
  }

  const contentType = ALLOWED_CONTENT_TYPES.has(msg.contentType) ? msg.contentType : 'text'

  const { count: priorCustomerMsgCount } = await db
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer')
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0

  const { error: msgError } = await db.from('messages').insert({
    conversation_id: conversation.id,
    sender_type: 'customer',
    content_type: contentType,
    content_text: msg.contentText,
    media_url: msg.mediaUrl,
    message_id: msg.externalMessageId,
    status: 'delivered',
    created_at: msg.timestamp.toISOString(),
    reply_to_message_id: replyToInternalId,
    interactive_reply_id: msg.interactiveReplyId,
  })
  if (msgError) {
    console.error('[inbound-message] error inserting message:', msgError)
    return null
  }

  const { error: convError } = await db
    .from('conversations')
    .update({
      last_message_text: msg.contentText || `[${msg.contentType}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id)
  if (convError) {
    console.error('[inbound-message] error updating conversation:', convError)
  }

  // A customer writing again re-opens the thread (issue #409).
  await reopenClosedConversation(db, conversation)

  await flagBroadcastReplyIfAny(msg.accountId, contactRecord.id)

  const flowResult = await dispatchInboundToFlows({
    accountId: msg.accountId,
    userId: msg.configOwnerUserId,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    message: msg.interactiveReplyId
      ? {
          kind: 'interactive_reply',
          reply_id: msg.interactiveReplyId,
          reply_title: msg.contentText ?? '',
          meta_message_id: msg.externalMessageId,
        }
      : {
          kind: 'text',
          text: msg.contentText ?? '',
          meta_message_id: msg.externalMessageId,
        },
    isFirstInboundMessage,
  })
  const flowConsumed = flowResult.consumed

  const inboundText = msg.contentText ?? ''
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
    if (msg.interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  if (contactOutcome.wasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')
  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId: msg.accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        interactive_reply_id: msg.interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  // Any contact who messages in and doesn't already have an open deal
  // gets one, native regardless of how they arrived (organic WhatsApp,
  // an Instagram bio link, a saved number) -- the Apify/Meta/site-form
  // bridge (POST /api/v1/deals) already creates deals for leads that
  // come through it with a specific source; this is the fallback for
  // everyone else, so every conversation has pipeline visibility, not
  // just leads from the automated bridges. Runs *after* the automation
  // triggers above so an account-configured keyword-match automation
  // (e.g. "message contains the phrase from ad campaign X" -> create_deal
  // with that campaign's source) gets first shot at creating the deal
  // with the right attribution; this call is then just the no-op check.
  await ensureDealForContact(
    msg.accountId,
    msg.configOwnerUserId,
    contactRecord.id,
    conversation.id,
    contactRecord.name || msg.senderPhone,
    msg.senderPhone,
    msg.adReferral ?? null,
    msg.contentText,
  )

  if (!flowConsumed && !msg.interactiveReplyId && inboundText.trim()) {
    const { data: channelConfig } = await db
      .from('whatsapp_config')
      .select('ai_enabled')
      .eq('id', msg.channelId)
      .maybeSingle()
    // Per-channel opt-out (migration 058) — an account can run a
    // human-only channel (e.g. a salesperson's own number) alongside
    // the AI-driven one(s). Defaults to enabled so a channel with no
    // row yet (shouldn't happen, but belt-and-braces) behaves like
    // every channel did before this toggle existed.
    if (channelConfig?.ai_enabled !== false) {
      await dispatchInboundToAiReply({
        accountId: msg.accountId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        configOwnerUserId: msg.configOwnerUserId,
      })
    }
  }

  await dispatchWebhookEvent(db, msg.accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: msg.externalMessageId,
    content_type: contentType,
    text: msg.contentText,
  })

  return { conversationId: conversation.id, contactId: contactRecord.id }
}

/**
 * Persists a message a rep sent manually from their own phone (not
 * through the CRM) so it shows up in the Inbox like any other outbound
 * message. Deliberately narrower than `processInboundMessage`: no
 * unread-count bump, no automations/Flows/AI-auto-reply dispatch, no
 * `ensureDealForContact` (this isn't a lead messaging in) — it only
 * needs to make the conversation thread complete. It DOES pause an
 * active Flow run, same as a CRM-composer send (send-message.ts) — a
 * human replying by any means is the same "yield, human is here"
 * signal.
 */
export async function processOutboundEchoMessage(
  msg: NormalizedOutboundEchoMessage
): Promise<InboundDispatchResult | null> {
  const db = supabaseAdmin()

  const contactOutcome = await findOrCreateContact(
    msg.accountId,
    msg.configOwnerUserId,
    msg.counterpartyPhone,
    msg.counterpartyName
  )
  if (!contactOutcome) return null
  const contactRecord = contactOutcome.contact

  const convResult = await findOrCreateConversation(
    msg.accountId,
    msg.configOwnerUserId,
    contactRecord.id,
    msg.channelId
  )
  if (!convResult) return null
  const conversation = convResult.conversation

  // `messages.message_id` has no unique constraint (just an index — see
  // 001_initial_schema.sql), so a webhook redelivery would otherwise
  // insert the same message twice.
  const { data: existingMsg } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversation.id)
    .eq('message_id', msg.externalMessageId)
    .maybeSingle()
  if (existingMsg) {
    return { conversationId: conversation.id, contactId: contactRecord.id }
  }

  const contentType = ALLOWED_CONTENT_TYPES.has(msg.contentType) ? msg.contentType : 'text'

  const { error: msgError } = await db.from('messages').insert({
    conversation_id: conversation.id,
    sender_type: 'agent',
    content_type: contentType,
    content_text: msg.contentText,
    media_url: msg.mediaUrl,
    message_id: msg.externalMessageId,
    status: 'sent',
    created_at: msg.timestamp.toISOString(),
  })
  if (msgError) {
    console.error('[outbound-echo] error inserting message:', msgError)
    return null
  }

  const lastMessageText = msg.contentText || `[${msg.contentType}]`
  const { error: convError } = await db
    .from('conversations')
    .update({
      last_message_text: lastMessageText,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id)
  if (convError) {
    console.error('[outbound-echo] error updating conversation:', convError)
  }

  // Uma pessoa respondeu pelo celular: a IA sai da conversa (o eco das
  // mensagens enviadas pela própria IA/CRM já foi descartado acima, pelo
  // `existingMsg`, e o UAZAPI nem as reenvia). Best-effort.
  const { error: pauseAiErr } = await db
    .from('conversations')
    .update({ ai_autoreply_disabled: true })
    .eq('id', conversation.id)
  if (pauseAiErr) {
    console.error('[outbound-echo] could not pause AI auto-reply:', pauseAiErr.message)
  }

  try {
    const { error: pauseErr } = await db
      .from('flow_runs')
      .update({
        status: 'paused_by_agent',
        ended_at: new Date().toISOString(),
        end_reason: 'agent_replied',
      })
      .eq('account_id', msg.accountId)
      .eq('contact_id', contactRecord.id)
      .eq('status', 'active')
    if (pauseErr) {
      console.error('[outbound-echo] pause-on-agent-send failed:', pauseErr.message)
    }
  } catch (err) {
    console.error(
      '[outbound-echo] pause-on-agent-send threw:',
      err instanceof Error ? err.message : err
    )
  }

  return { conversationId: conversation.id, contactId: contactRecord.id }
}

/**
 * Ensures the contact has an open deal, creating one in the account's
 * default pipeline (oldest pipeline, first stage by position -- same
 * default POST /api/v1/deals uses) if it doesn't. Best-effort: a
 * fresh account with no pipeline yet just skips this rather than
 * blocking message ingestion.
 */
async function ensureDealForContact(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
  conversationId: string,
  title: string,
  contactPhone: string,
  adReferral?: {
    adId: string | null
    ctwaClid: string | null
    headline: string | null
    sourceUrl: string | null
    /** Best-effort Graph API lookup (see resolveAdNameCached in the
     *  Meta webhook route) — human-readable ad name, e.g. "IMG 6".
     *  `null` when the lookup token lacks `ads_read` or the call
     *  otherwise failed; every other field above still applies. */
    resolvedName: string | null
  } | null,
  firstMessageText?: string | null,
): Promise<void> {
  const db = supabaseAdmin()

  const { data: existing } = await db
    .from('deals')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .eq('status', 'open')
    .limit(1)
    .maybeSingle()
  if (existing) return

  // Per-account toggle (migration 079), default false for everyone: a
  // WhatsApp message no longer auto-creates a deal on its own for any
  // account, Fuse's own included — a stray/spam message must never
  // silently spawn a "WhatsApp Direto" card. The Inbox's manual "Criar
  // negócio" button (unaffected by this flag) is the deliberate,
  // one-click replacement; an account can still opt back into the old
  // automatic behaviour by flipping this column to true.
  const { data: accountFlags } = await db
    .from('accounts')
    .select('auto_create_deal_on_first_message, feature_flags')
    .eq('id', accountId)
    .maybeSingle()
  if (accountFlags?.auto_create_deal_on_first_message === false) return

  // Canal sem referência de anúncio (UAZAPI): se a 1ª mensagem contém uma
  // frase de anúncio cadastrada na conta (feature_flags.ad_message_markers),
  // o lead é tratado como vindo de anúncio. Sem frase cadastrada, nada muda.
  if (!adReferral && matchesAdMessageMarker(firstMessageText, readAdMessageMarkers(accountFlags?.feature_flags))) {
    adReferral = { adId: null, ctwaClid: null, headline: null, sourceUrl: null, resolvedName: null }
  }

  // A `referral` object means this contact's first message came from
  // tapping a Click-to-WhatsApp ad (or an ad's "Send message" CTA) —
  // attribute it the same way as the other paid-traffic bridges
  // (see [[project_meta_leads_sync]]) instead of the generic organic
  // fallback, and keep the ad id / click id on the deal since nothing
  // else in this pipeline carries them.
  const source = adReferral ? 'Tráfego Pago (Meta/Google Ads)' : 'WhatsApp Direto'
  // `campaign` is the field the Reports page groups by to compare
  // performance one level below `source` (see loadCampaignReport).
  // Prefer the resolved ad name ("IMG 6") when the webhook route
  // managed to look it up (needs `ads_read` on the token — see
  // resolveAdNameCached); fall back to the raw ad id, never the
  // headline: with this account's convention of reusing the same ad
  // copy across every creative in a test round and varying only the
  // image (see estrategia-campanha-r2-click-to-whatsapp.md section 5),
  // the headline is identical across all 10 ads and would collapse
  // them into one bucket.
  const campaign = adReferral
    ? adReferral.resolvedName ?? adReferral.adId ?? adReferral.headline
    : null
  const notes = adReferral
    ? [
        'Origem: Click-to-WhatsApp',
        adReferral.headline ? `Anúncio: ${adReferral.headline}` : null,
        adReferral.adId ? `Ad ID: ${adReferral.adId}` : null,
        adReferral.ctwaClid ? `CTWA Click ID: ${adReferral.ctwaClid}` : null,
        adReferral.sourceUrl ? `Origem do clique: ${adReferral.sourceUrl}` : null,
      ]
        .filter(Boolean)
        .join('\n')
    : null

  try {
    const { pipelineId, stageId } = await resolvePipelineAndStage(db, accountId)

    const { data: account } = await db
      .from('accounts')
      .select('default_currency')
      .eq('id', accountId)
      .maybeSingle()

    const { data: deal, error } = await db
      .from('deals')
      .insert({
        user_id: configOwnerUserId,
        account_id: accountId,
        pipeline_id: pipelineId,
        stage_id: stageId,
        contact_id: contactId,
        conversation_id: conversationId,
        title,
        value: 0,
        currency: account?.default_currency ?? null,
        source,
        campaign,
        notes,
        status: 'open',
      })
      .select('id')
      .single()
    if (error || !deal) {
      console.error('[inbound-message] ensureDealForContact insert failed:', error)
    } else {
      // Not dispatched for deals created via POST /api/v1/deals (site
      // form, Meta Lead Ads sync, Apify) -- those callers already wrote
      // their own record of the lead (spreadsheet row, etc.) before
      // calling the API, so firing this here would double it up. This
      // is specifically the "nobody else logged this lead" fallback
      // path (organic/direct WhatsApp contact, or now Click-to-WhatsApp
      // via the referral object), so it's always safe to notify
      // subscribers here.
      await dispatchWebhookEvent(db, accountId, 'deal.created', {
        deal_id: deal.id,
        title,
        source,
        contact: { id: contactId, name: title, phone: contactPhone },
      })
    }
  } catch (err) {
    if (err instanceof DealError) {
      // Expected on a brand-new account with no pipeline configured
      // yet -- not worth an error-level log.
      console.warn('[inbound-message] ensureDealForContact skipped:', err.message)
      return
    }
    console.error('[inbound-message] ensureDealForContact failed:', err)
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast. Best-effort — failures here must
 * not break the main inbound-message flow.
 */
async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(account_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (error || !recs || recs.length === 0) return

    const row = recs[0]
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id)

    if (updErr) {
      console.error('Error marking broadcast recipient replied:', updErr)
    }
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve a provider-side message id into the matching internal UUID,
 * scoped to one conversation. Returns null when we never received the
 * parent (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByExternalId(
  externalId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', externalId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[inbound-message] lookupInternalIdByExternalId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

/**
 * Persist an inbound reaction. Reactions are not new messages — they're
 * per-(target, actor) state. Upserts/deletes on `message_reactions`,
 * never writes a row into `messages`.
 */
async function handleReaction(
  reaction: { emoji: string; targetExternalMessageId: string },
  conversationId: string,
  contactId: string
) {
  const targetInternalId = await lookupInternalIdByExternalId(
    reaction.targetExternalMessageId,
    conversationId
  )
  if (!targetInternalId) {
    console.warn(
      '[inbound-message] reaction target message not found; skipping',
      reaction.targetExternalMessageId
    )
    return
  }

  // Empty emoji = removal (matches Meta's Cloud API convention, reused
  // here as the normalized shape's removal signal).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[inbound-message] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[inbound-message] reaction upsert failed:', upsertError.message)
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  wasCreated: boolean
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string
): Promise<ContactOutcome | null> {
  const existingContact = await findExistingContact(supabaseAdmin(), accountId, phone)

  if (existingContact) {
    // Never downgrade an already-known real name to a bare phone
    // number — a later message without a WhatsApp pushName (common),
    // or an outbound-echo event (a rep replying from their own
    // phone's native app, which never has a counterparty pushName at
    // all), both fall back to `name === phone` here.
    if (name && name !== existingContact.name && !looksLikePhoneNumber(name)) {
      await supabaseAdmin()
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
    }
    return { contact: existingContact, wasCreated: false }
  }

  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone,
      name: name || phone,
    })
    .select()
    .single()

  if (createError) {
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContact(supabaseAdmin(), accountId, phone)
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('[inbound-message] error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
  channelId: string
) {
  const { data: existingRows, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .eq('whatsapp_config_id', channelId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('[inbound-message] error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false }
  }

  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
      whatsapp_config_id: channelId,
    })
    .select()
    .single()

  if (createError) {
    if (isUniqueViolation(createError)) {
      const { data: raced } = await supabaseAdmin()
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .eq('whatsapp_config_id', channelId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false }
      }
    }
    console.error('[inbound-message] error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
