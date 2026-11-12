import { NextResponse, after } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { normalizePhone, looksLikePhoneNumber } from '@/lib/whatsapp/phone-utils'
import { hashInboundWebhookToken, timingSafeHexEqual } from '@/lib/webhooks/inbound-tokens'
import { parseInboundWebhookPayload } from '@/lib/webhooks/inbound-parse'
import { planDealPlacement } from '@/lib/webhooks/advance-deal'
import { resolveContactLanguage } from '@/lib/webhooks/language-tag'

/**
 * POST /api/webhooks/inbound/[id]?token=<plaintext>
 *
 * Public receiving endpoint for an account's own inbound webhook
 * connection (Settings → Integrações, migration 066) — the URL an
 * external tool (a checkout platform, a form, anything that can POST
 * JSON) is configured to call. No signed-in user; `token` is the
 * connection's bearer credential, checked against the stored hash the
 * same way an API key is (see api-keys/keys.ts).
 *
 * Ack fast, process after — same rationale as the Meta/UAZAPI webhook
 * routes: the sender may retry on a slow response, and serverless
 * functions can be frozen the instant the response is sent.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const token = new URL(request.url).searchParams.get('token') ?? ''
  if (!token) {
    return NextResponse.json({ error: 'Missing token' }, { status: 401 })
  }

  const admin = supabaseAdmin()
  const { data: webhook, error } = await admin
    .from('inbound_webhooks')
    .select('*')
    .eq('id', id)
    .maybeSingle()

  if (error || !webhook || !timingSafeHexEqual(hashInboundWebhookToken(token), webhook.token_hash)) {
    console.warn('[inbound-webhook] rejected request with invalid id/token')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }
  if (!webhook.is_active) {
    return NextResponse.json({ error: 'Connection disabled' }, { status: 403 })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  after(async () => {
    try {
      await processInboundWebhook(webhook, body)
    } catch (err) {
      console.error('[inbound-webhook] error processing event:', err)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function processInboundWebhook(webhook: any, rawBody: unknown) {
  const admin = supabaseAdmin()
  // The account's default country completes numbers sent without a country
  // code. A select error (column not migrated yet) falls back to Brazil.
  const { data: acct } = await admin
    .from('accounts')
    .select('default_phone_country')
    .eq('id', webhook.account_id)
    .maybeSingle()
  const parsed = parseInboundWebhookPayload(rawBody, {
    defaultCountry: (acct as { default_phone_country?: string } | null)?.default_phone_country,
  })

  admin
    .from('inbound_webhooks')
    .update({ last_received_at: new Date().toISOString() })
    .eq('id', webhook.id)
    .then(
      () => {},
      () => {},
    )

  let contactId: string | null = null

  if (parsed.contactPhone) {
    const phone = normalizePhone(parsed.contactPhone)
    let contact = await findExistingContact(admin, webhook.account_id, phone)

    if (!contact) {
      const { data: newContact, error: createError } = await admin
        .from('contacts')
        .insert({
          account_id: webhook.account_id,
          user_id: webhook.user_id,
          phone,
          name: parsed.contactName || phone,
          email: parsed.contactEmail || null,
        })
        .select()
        .single()

      if (createError) {
        if (isUniqueViolation(createError)) {
          // Lost the create race to a concurrent request (e.g. two
          // webhook deliveries for the same new buyer landing close
          // together) — re-resolve the winning row. It was very likely
          // inserted with name=phone (whichever request got there first
          // may not have had a name yet either), so still apply the
          // same name-sync check below instead of leaving it stale.
          contact = await findExistingContact(admin, webhook.account_id, phone)
        } else {
          console.error('[inbound-webhook] error creating contact:', createError)
        }
      } else {
        contact = newContact
      }
    }
    if (contact && parsed.contactName && parsed.contactName !== contact.name && !looksLikePhoneNumber(parsed.contactName)) {
      await admin
        .from('contacts')
        .update({ name: parsed.contactName, updated_at: new Date().toISOString() })
        .eq('id', contact.id)
      contact = { ...contact, name: parsed.contactName }
    }

    if (contact) {
      contactId = contact.id as string

      // Only auto-create a deal when the connection has a fixed
      // pipeline/stage (migration 077) — a connection left without
      // one expects the automation itself to add a "Criar negócio"
      // step instead, so this stays silent to avoid a double deal.
      if (parsed.action === 'open' && webhook.pipeline_id && webhook.stage_id) {
        const { data: openDeals } = await admin
          .from('deals')
          .select('id, stage_id')
          .eq('account_id', webhook.account_id)
          .eq('contact_id', contactId)
          .eq('status', 'open')

        const { data: pipelineStages } = await admin
          .from('pipeline_stages')
          .select('id, pipeline_id, position')
          .eq('pipeline_id', webhook.pipeline_id)

        // Stages of the deals' own pipelines are needed too, so a deal in
        // another pipeline is recognized as such (and left alone).
        const otherStageIds = (openDeals ?? [])
          .map((d) => d.stage_id as string)
          .filter((id) => !(pipelineStages ?? []).some((s) => s.id === id))
        const { data: otherStages } = otherStageIds.length
          ? await admin.from('pipeline_stages').select('id, pipeline_id, position').in('id', otherStageIds)
          : { data: [] }

        const placement = planDealPlacement(
          (openDeals ?? []) as Array<{ id: string; stage_id: string }>,
          [...(pipelineStages ?? []), ...(otherStages ?? [])] as Array<{
            id: string
            pipeline_id: string
            position: number
          }>,
          { pipelineId: webhook.pipeline_id, stageId: webhook.stage_id },
        )

        if (placement.kind === 'advance') {
          const { error: moveError } = await admin
            .from('deals')
            .update({ stage_id: webhook.stage_id, updated_at: new Date().toISOString() })
            .eq('account_id', webhook.account_id)
            .in('id', placement.dealIds)
          if (moveError) {
            console.error('[inbound-webhook] deal stage advance failed:', moveError)
          }
        } else if (placement.kind === 'create') {
          const { error: dealError } = await admin.from('deals').insert({
            account_id: webhook.account_id,
            user_id: webhook.user_id,
            pipeline_id: webhook.pipeline_id,
            stage_id: webhook.stage_id,
            contact_id: contactId,
            title: parsed.dealTitle || parsed.contactName || phone,
            value: parsed.dealValue ?? 0,
            currency: parsed.dealCurrency || null,
            // 'deals.source' has a CHECK constraint (DEAL_SOURCES,
            // src/lib/deals/source.ts) allowing only a fixed PT-BR
            // vocabulary — the connection's free-text name (e.g. a
            // client-chosen "[COMPRA APROVADA] Curso X") never matches
            // it. 'Webhook' (migration 078) is the accurate category
            // for "an external system posted to our webhook"; the
            // connection's own name is preserved in campaign instead,
            // alongside whatever product name the payload carried.
            source: 'Webhook',
            campaign: parsed.campaign ? `${parsed.campaign} (${webhook.name})` : webhook.name,
            status: 'open',
          })
          if (dealError) {
            console.error('[inbound-webhook] deal insert failed:', dealError)
          }
        }
      } else if (parsed.action === 'lost') {
        await admin
          .from('deals')
          .update({ status: 'lost' })
          .eq('account_id', webhook.account_id)
          .eq('contact_id', contactId)
          .eq('status', 'open')
      }
    }
  }

  // Language of the lead (pt/es), exposed as {{ vars.idioma }} and, for
  // Spanish, as the `idioma_es` tag so an automation's Condition step can
  // branch on it. Never let a failure here block the automations.
  let idioma = 'pt'
  try {
    idioma = await resolveContactLanguage(admin, {
      accountId: webhook.account_id,
      userId: webhook.user_id,
      contactId,
      phone: parsed.contactPhone,
      countryIso: parsed.country,
    })
  } catch (err) {
    console.error('[inbound-webhook] language detection failed:', err)
  }
  parsed.vars.idioma = idioma
  parsed.vars.pais = parsed.country ?? ''

  // Fires regardless of whether a contact/deal was touched — an
  // account may just want to react to the raw event (e.g. an internal
  // Slack-style notification) without any CRM record involved.
  await runAutomationsForTrigger({
    accountId: webhook.account_id,
    triggerType: 'webhook_received',
    contactId,
    context: {
      webhook_id: webhook.id,
      vars: parsed.vars,
    },
  })
}
