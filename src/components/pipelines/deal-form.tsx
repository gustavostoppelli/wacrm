"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import { CURRENCIES } from "@/lib/currency";
import {
  findExistingContact,
  isExactMatch,
  isUniqueViolation,
  type ExistingContact,
} from "@/lib/contacts/dedupe";
import { DEAL_SOURCES } from "@/lib/deals/source";
import { LOST_REASONS } from "@/lib/deals/lost-reason";
import { lostMovePatch, reopenMovePatch } from "@/lib/deals/lost-stage";
import type {
  Contact,
  Conversation,
  Deal,
  DealStatus,
  PipelineStage,
  Profile,
  Tag,
} from "@/types";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Check,
  X,
  Trash2,
  MessageSquare,
  DollarSign,
  Loader2,
  UserPlus,
  ArrowLeft,
  AlertTriangle,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { DealTasks } from "./deal-tasks";
import { DealConversationHistory } from "./deal-conversation-history";
import { DealTagPicker } from "./deal-tag-picker";
import { diffTagIds } from "@/lib/deals/tags";

// Converts a stored UTC ISO timestamp into the local "YYYY-MM-DDTHH:mm"
// string a `datetime-local` input expects — the reverse of `new
// Date(value).toISOString()` used when saving.
function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface DealFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  deal?: Deal | null;
  pipelineId: string;
  stages: PipelineStage[];
  defaultStageId?: string;
  onSaved: () => void;
}

export function DealForm({
  open,
  onOpenChange,
  deal,
  pipelineId,
  stages,
  defaultStageId,
  onSaved,
}: DealFormProps) {
  const t = useTranslations("Pipelines.form");
  const supabase = createClient();
  const { accountId, defaultCurrency, canDeleteDeals, dealTagsEnabled } = useAuth();

  const [title, setTitle] = useState("");
  const [value, setValue] = useState("");
  const [currency, setCurrency] = useState(defaultCurrency);
  const [contactId, setContactId] = useState("");
  const [stageId, setStageId] = useState("");
  const [assignedTo, setAssignedTo] = useState("");
  const [expectedCloseDate, setExpectedCloseDate] = useState("");
  const [meetingScheduledAt, setMeetingScheduledAt] = useState("");
  const [notes, setNotes] = useState("");
  const [source, setSource] = useState("");
  const [city, setCity] = useState("");
  const [leadScore, setLeadScore] = useState("");
  const [accountTags, setAccountTags] = useState<Tag[]>([]);
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [initialTagIds, setInitialTagIds] = useState<string[]>([]);

  const [contacts, setContacts] = useState<Contact[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [linkedConversation, setLinkedConversation] =
    useState<Conversation | null>(null);

  // "New contact" mode: the contact field switches from the existing-
  // contacts <select> to Name + Phone inputs. On save, a Contact row is
  // created first (same dedupe path as the Contacts page form) and its
  // id is used as the deal's contact_id.
  const [creatingContact, setCreatingContact] = useState(false);
  const [newContactName, setNewContactName] = useState("");
  const [newContactPhone, setNewContactPhone] = useState("");
  const [dupMatch, setDupMatch] = useState<
    { contact: ExistingContact; exact: boolean } | null
  >(null);
  const [checkingDup, setCheckingDup] = useState(false);

  const [saving, setSaving] = useState(false);
  const [statusAction, setStatusAction] = useState<DealStatus | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [lostReasonPrompt, setLostReasonPrompt] = useState(false);
  const [lostReason, setLostReason] = useState<string>("");
  const [lostReasonDetail, setLostReasonDetail] = useState("");

  // Reset the form fields every time the sheet opens or its input
  // props change. This is a legitimate prop-driven sync; the rule is
  // over-cautious here, hence the block-level disable.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!open) return;
    setConfirmDelete(false);
    setLostReasonPrompt(false);
    setLostReason("");
    setLostReasonDetail("");
    setCreatingContact(false);
    setNewContactName("");
    setNewContactPhone("");
    setDupMatch(null);
    if (dealTagsEnabled) {
      supabase
        .from("tags")
        .select("*")
        .in("applies_to", ["deal", "both"])
        .order("name")
        .then(({ data }) => setAccountTags((data ?? []) as Tag[]));
    }
    const currentTagIds = dealTagsEnabled ? (deal?.tags ?? []).map((tg) => tg.id) : [];
    setTagIds(currentTagIds);
    setInitialTagIds(currentTagIds);
    if (deal) {
      setTitle(deal.title);
      setValue(String(deal.value ?? ""));
      setCurrency(deal.currency || defaultCurrency);
      // contact_id is nullable when the contact has been deleted
      // (migration 004: ON DELETE SET NULL). "" means "no selection".
      setContactId(deal.contact_id ?? "");
      setStageId(deal.stage_id);
      setAssignedTo(deal.assigned_to ?? "");
      setExpectedCloseDate(deal.expected_close_date ?? "");
      setMeetingScheduledAt(toDatetimeLocalValue(deal.meeting_scheduled_at));
      setNotes(deal.notes ?? "");
      setSource(deal.source ?? "");
      setCity(deal.city ?? "");
      setLeadScore(
        typeof deal.lead_score === "number" ? String(deal.lead_score) : "",
      );
    } else {
      setTitle("");
      setValue("");
      setCurrency(defaultCurrency);
      setContactId("");
      setStageId(defaultStageId || stages[0]?.id || "");
      setAssignedTo("");
      setExpectedCloseDate("");
      setMeetingScheduledAt("");
      setNotes("");
      setSource("");
      setCity("");
      setLeadScore("");
    }
  }, [open, deal, defaultStageId, stages, defaultCurrency, dealTagsEnabled, supabase]);
  /* eslint-enable react-hooks/set-state-in-effect */

  // Load supporting data once the sheet is open
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      const [c, p] = await Promise.all([
        supabase.from("contacts").select("*").order("name"),
        supabase.from("profiles").select("*").order("full_name"),
      ]);
      if (cancelled) return;
      setContacts((c.data ?? []) as Contact[]);
      setProfiles((p.data ?? []) as Profile[]);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, supabase]);

  // Fetch linked conversation for the selected contact (newest open one).
  // Clearing on no-selection is sync with prop state; the populated
  // case runs setLinkedConversation inside the async fetch callback.
  useEffect(() => {
    if (!open || !contactId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLinkedConversation(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("conversations")
        .select("*")
        .eq("contact_id", contactId)
        .order("last_message_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (cancelled) return;
      setLinkedConversation((data as Conversation | null) ?? null);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, contactId, supabase]);

  // Look up an existing contact with this number, so a manually-typed
  // contact doesn't create a second row for someone already saved.
  // Runs on blur, mirroring the Contacts page form.
  async function checkDuplicate() {
    if (!accountId) return;
    const value = newContactPhone.trim();
    if (!value) {
      setDupMatch(null);
      return;
    }
    setCheckingDup(true);
    try {
      const existing = await findExistingContact(supabase, accountId, value);
      setDupMatch(
        existing
          ? { contact: existing, exact: isExactMatch(existing, value) }
          : null,
      );
    } finally {
      setCheckingDup(false);
    }
  }

  async function handleSave() {
    if (creatingContact) {
      if (!newContactPhone.trim()) {
        toast.error(t("toastPhoneRequired"));
        return;
      }
      if (dupMatch?.exact) {
        toast.error(t("toastContactConflict"));
        return;
      }
    } else if (!contactId) {
      toast.error(t("toastRequired"));
      return;
    }
    if (!title.trim() || !stageId) {
      toast.error(t("toastRequired"));
      return;
    }
    setSaving(true);

    const {
      data: { session: authSession },
    } = await supabase.auth.getSession();
    const user = authSession?.user;
    if (!user) {
      toast.error(t("toastNotSignedIn"));
      setSaving(false);
      return;
    }
    if (!accountId) {
      toast.error(t("toastNotLinked"));
      setSaving(false);
      return;
    }

    let resolvedContactId = contactId;
    if (creatingContact) {
      const { data: newContact, error: contactError } = await supabase
        .from("contacts")
        .insert({
          user_id: user.id,
          account_id: accountId,
          name: newContactName.trim() || null,
          phone: newContactPhone.trim(),
        })
        .select("id")
        .single();
      if (contactError || !newContact) {
        if (isUniqueViolation(contactError)) {
          toast.error(t("toastContactConflict"));
          const existing = await findExistingContact(
            supabase,
            accountId,
            newContactPhone.trim(),
          );
          if (existing) setDupMatch({ contact: existing, exact: true });
        } else {
          toast.error(t("toastFailedCreateContact"));
        }
        setSaving(false);
        return;
      }
      resolvedContactId = newContact.id;
    }

    const payload = {
      title: title.trim(),
      value: parseFloat(value) || 0,
      currency,
      contact_id: resolvedContactId,
      pipeline_id: pipelineId,
      stage_id: stageId,
      assigned_to: assignedTo || null,
      notes: notes.trim() || null,
      expected_close_date: expectedCloseDate || null,
      // Reopens the close-date alert (052) when the date actually
      // changes, so pushing it out (or setting a new one after the
      // last alert fired) doesn't leave it permanently silenced.
      // Left untouched on unrelated edits (e.g. just editing notes).
      ...(deal && (deal.expected_close_date ?? "") !== expectedCloseDate
        ? { close_date_alert_sent_at: null }
        : {}),
      meeting_scheduled_at: meetingScheduledAt
        ? new Date(meetingScheduledAt).toISOString()
        : null,
      source: source || null,
      city: city.trim() || null,
      lead_score: leadScore.trim() ? Math.max(0, Math.min(100, Math.round(Number(leadScore)))) : null,
    };

    async function saveDealTags(dealId: string) {
      if (!dealTagsEnabled) return;
      const { add, remove } = diffTagIds(initialTagIds, tagIds);
      if (add.length > 0) {
        const { error } = await supabase
          .from("deal_tags")
          .upsert(add.map((tag_id) => ({ deal_id: dealId, tag_id })), { onConflict: "deal_id,tag_id" });
        if (error) toast.error(t("toastTagsFailed"));
      }
      if (remove.length > 0) {
        const { error } = await supabase.from("deal_tags").delete().eq("deal_id", dealId).in("tag_id", remove);
        if (error) toast.error(t("toastTagsFailed"));
      }
    }

    if (deal) {
      const { error } = await supabase
        .from("deals")
        .update(payload)
        .eq("id", deal.id);
      if (error) {
        toast.error(t("toastFailedSave"));
        setSaving(false);
        return;
      }
      await saveDealTags(deal.id);
    } else {
      const { data: newDeal, error } = await supabase
        .from("deals")
        .insert({ ...payload, user_id: user.id, account_id: accountId, status: "open" })
        .select("id")
        .single();
      if (error || !newDeal) {
        toast.error(t("toastFailedCreate"));
        setSaving(false);
        return;
      }
      await saveDealTags(newDeal.id);
      // Best-effort: lets any account-configured `deal.created` webhook
      // (e.g. syncing this lead into an external spreadsheet) fire for
      // manually-created deals too. Never blocks the save on failure.
      fetch("/api/deals/notify-created", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deal_id: newDeal.id }),
      }).catch(() => {});
    }

    setSaving(false);
    toast.success(deal ? t("toastUpdated") : t("toastCreated"));
    onOpenChange(false);
    onSaved();
  }

  async function handleStatusChange(
    status: DealStatus,
    reason?: { lostReason: string; lostReasonDetail: string },
  ) {
    if (!deal) return;
    setStatusAction(status);
    const payload: Record<string, unknown> = { status };
    if (status === "lost" && reason) {
      payload.lost_reason = reason.lostReason;
      payload.lost_reason_detail =
        reason.lostReason === "Outro" ? reason.lostReasonDetail.trim() || null : null;
    } else if (status !== "lost") {
      // Reopening (or marking won) clears any stale loss reason from a
      // previous lost->reopened->lost cycle.
      payload.lost_reason = null;
      payload.lost_reason_detail = null;
    }
    // Perdido vai para a etapa "perdidos" do funil; reabrir volta à origem.
    if (status === "lost") {
      Object.assign(payload, lostMovePatch(stages, deal.stage_id) ?? {});
    } else {
      Object.assign(payload, reopenMovePatch(stages, deal.stage_id, deal.lost_from_stage_id));
    }
    const { error } = await supabase
      .from("deals")
      .update(payload)
      .eq("id", deal.id);
    setStatusAction(null);
    if (error) {
      toast.error(t("toastFailedStatus"));
      return;
    }
    toast.success(
      status === "won" ? t("toastMarkedWon") : status === "lost" ? t("toastMarkedLost") : t("toastReopened"),
    );
    onOpenChange(false);
    onSaved();
  }

  async function handleDelete() {
    if (!deal) return;
    setDeleting(true);
    // .select() forces the response to include the rows Postgres actually
    // deleted. Without it, a delete blocked by RLS (e.g. an "agent" role,
    // now restricted to admin+ — see canDeleteDeals) still comes back with
    // no `error` and 0 rows affected, which used to show a false "deleted"
    // success toast even though the deal is still sitting there untouched.
    const { data, error } = await supabase
      .from("deals")
      .delete()
      .eq("id", deal.id)
      .select("id");
    setDeleting(false);
    if (error) {
      toast.error(t("toastFailedDelete"));
      return;
    }
    if (!data || data.length === 0) {
      toast.error(t("toastNotAllowedDelete"));
      return;
    }
    toast.success(t("toastDeleted"));
    setConfirmDelete(false);
    onOpenChange(false);
    onSaved();
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="bg-popover border-border text-popover-foreground sm:max-w-lg w-full p-0"
      >
        <div className="flex h-full flex-col">
          <SheetHeader className="border-b border-border/50 p-4">
            <SheetTitle className="text-popover-foreground">
              {deal ? t("editDeal") : t("newDeal")}
            </SheetTitle>
          </SheetHeader>

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {deal && (
              <DealConversationHistory contactId={deal.contact_id} />
            )}

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("title")}</Label>
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("titlePlaceholder")}
                className="border-border bg-muted text-foreground"
              />
            </div>

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("contact")}</Label>

              {creatingContact ? (
                <div className="space-y-2 rounded-lg border border-border bg-muted/50 p-3">
                  <Input
                    value={newContactName}
                    onChange={(e) => setNewContactName(e.target.value)}
                    placeholder={t("newContactNamePlaceholder")}
                    className="border-border bg-muted text-foreground"
                  />
                  <Input
                    value={newContactPhone}
                    onChange={(e) => {
                      setNewContactPhone(e.target.value);
                      if (dupMatch) setDupMatch(null);
                    }}
                    onBlur={checkDuplicate}
                    placeholder={t("newContactPhonePlaceholder")}
                    className="border-border bg-muted text-foreground"
                  />
                  {dupMatch && (
                    <div
                      className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs ${
                        dupMatch.exact
                          ? "border-red-500/40 bg-red-500/10 text-red-300"
                          : "border-amber-500/40 bg-amber-500/10 text-amber-300"
                      }`}
                    >
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                      <p>{dupMatch.exact ? t("dupExact") : t("dupSimilar")}</p>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setCreatingContact(false);
                      setNewContactName("");
                      setNewContactPhone("");
                      setDupMatch(null);
                    }}
                    className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <ArrowLeft className="h-3 w-3" />
                    {t("useExistingContact")}
                  </button>
                </div>
              ) : (
                <>
                  <select
                    value={contactId}
                    onChange={(e) => setContactId(e.target.value)}
                    className="h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
                  >
                    <option value="">{t("selectContact")}</option>
                    {contacts.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name || c.phone}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setCreatingContact(true)}
                    className="inline-flex items-center gap-1.5 self-start text-xs text-primary hover:underline"
                  >
                    <UserPlus className="h-3 w-3" />
                    {t("newContact")}
                  </button>

                  {linkedConversation && (
                    <Link
                      href="/inbox"
                      className="mt-1 inline-flex items-center gap-1.5 self-start rounded-md bg-primary/10 px-2 py-1 text-xs text-primary hover:bg-primary/20"
                    >
                      <MessageSquare className="h-3 w-3" />
                      {t("linkToConversation")}
                    </Link>
                  )}
                </>
              )}
            </div>

            <div className="grid grid-cols-[1fr_110px] gap-3">
              <div className="grid gap-2">
                <Label className="text-muted-foreground">{t("value")}</Label>
                <div className="relative">
                  <DollarSign className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    type="number"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    placeholder="0"
                    className="border-border bg-muted pl-7 text-foreground"
                  />
                </div>
              </div>
              <div className="grid gap-2">
                <Label className="text-muted-foreground">{t("currency")}</Label>
                <select
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  className="h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary"
                >
                  {CURRENCIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("expectedCloseDate")}</Label>
              <Input
                type="date"
                value={expectedCloseDate}
                onChange={(e) => setExpectedCloseDate(e.target.value)}
                className="border-border bg-muted text-foreground"
              />
            </div>

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("meetingScheduledAt")}</Label>
              <Input
                type="datetime-local"
                value={meetingScheduledAt}
                onChange={(e) => setMeetingScheduledAt(e.target.value)}
                className="border-border bg-muted text-foreground"
              />
            </div>

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("stage")}</Label>
              <select
                value={stageId}
                onChange={(e) => setStageId(e.target.value)}
                className="h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary"
              >
                {stages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("source")}</Label>
              <select
                value={source}
                onChange={(e) => setSource(e.target.value)}
                className="h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary"
              >
                <option value="">{t("selectSource")}</option>
                {DEAL_SOURCES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("city")}</Label>
              <Input
                value={city}
                onChange={(e) => setCity(e.target.value)}
                placeholder={t("cityPlaceholder")}
                className="border-border bg-muted text-foreground"
              />
            </div>

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("leadScore")}</Label>
              <Input
                type="number"
                min={0}
                max={100}
                value={leadScore}
                onChange={(e) => setLeadScore(e.target.value)}
                placeholder={t("leadScorePlaceholder")}
              />
            </div>

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("assignedTo")}</Label>
              <select
                value={assignedTo}
                onChange={(e) => setAssignedTo(e.target.value)}
                className="h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary"
              >
                <option value="">{t("unassigned")}</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.full_name || p.email}
                  </option>
                ))}
              </select>
            </div>

            {dealTagsEnabled && (
              <div className="grid gap-2">
                <Label className="text-muted-foreground">{t("tags")}</Label>
                <DealTagPicker
                  tags={accountTags}
                  selectedIds={tagIds}
                  onChange={setTagIds}
                  disabled={saving}
                  emptyText={t("tagsEmpty")}
                />
              </div>
            )}

            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t("notes")}</Label>
              <Textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={t("notesPlaceholder")}
                className="min-h-[100px] border-border bg-muted text-foreground"
              />
            </div>

            {deal && accountId && (
              <DealTasks
                dealId={deal.id}
                accountId={accountId}
                contactId={deal.contact_id}
                profiles={profiles}
              />
            )}

            {deal && (
              <div className="space-y-2 rounded-lg border border-border bg-muted/50 p-3">
                <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  {t("status")}
                </p>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    onClick={() => handleStatusChange("won")}
                    disabled={!!statusAction || deal.status === "won"}
                    className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                  >
                    {statusAction === "won" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <>
                        <Check className="mr-1 h-4 w-4" />
                        {t("markAsWon")}
                      </>
                    )}
                  </Button>
                  <Button
                    type="button"
                    onClick={() => setLostReasonPrompt(true)}
                    disabled={!!statusAction || deal.status === "lost"}
                    className="flex-1 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    {statusAction === "lost" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <>
                        <X className="mr-1 h-4 w-4" />
                        {t("markAsLost")}
                      </>
                    )}
                  </Button>
                </div>

                {lostReasonPrompt && (
                  <div className="space-y-2 rounded-md border border-red-500/30 bg-red-500/10 p-2.5">
                    <Label className="text-xs text-red-300">{t("lostReasonLabel")}</Label>
                    <select
                      value={lostReason}
                      onChange={(e) => setLostReason(e.target.value)}
                      className="h-9 w-full rounded-lg border border-border bg-muted px-2.5 text-sm text-foreground outline-none focus:border-primary"
                    >
                      <option value="" disabled>
                        {t("lostReasonSelect")}
                      </option>
                      {LOST_REASONS.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                    {lostReason === "Outro" && (
                      <Input
                        value={lostReasonDetail}
                        onChange={(e) => setLostReasonDetail(e.target.value)}
                        placeholder={t("lostReasonDetailPlaceholder")}
                        className="border-border bg-muted text-foreground"
                      />
                    )}
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setLostReasonPrompt(false)}
                        className="flex-1 border-border bg-transparent text-muted-foreground hover:bg-muted"
                      >
                        {t("cancel")}
                      </Button>
                      <Button
                        type="button"
                        disabled={!lostReason}
                        onClick={() => {
                          setLostReasonPrompt(false);
                          handleStatusChange("lost", { lostReason, lostReasonDetail });
                        }}
                        className="flex-1 bg-red-600 text-white hover:bg-red-700"
                      >
                        {t("confirm")}
                      </Button>
                    </div>
                  </div>
                )}

                {deal.status && deal.status !== "open" && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => handleStatusChange("open")}
                    disabled={!!statusAction}
                    className="w-full text-muted-foreground hover:text-foreground"
                  >
                    {t("reopenDeal")}
                  </Button>
                )}
              </div>
            )}
          </div>

          <div className="border-t border-border/50 bg-popover/80 p-4">
            <div className="flex gap-2">
              <Button
                variant="outline"
                onClick={() => onOpenChange(false)}
                className="flex-1 border-border bg-transparent text-muted-foreground hover:bg-muted"
              >
                {t("cancel")}
              </Button>
              <Button
                onClick={handleSave}
                disabled={
                  saving ||
                  checkingDup ||
                  !title.trim() ||
                  !stageId ||
                  (creatingContact ? !newContactPhone.trim() : !contactId)
                }
                className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90"
              >
                {saving ? t("saving") : deal ? t("saveChanges") : t("createDeal")}
              </Button>
            </div>

            {deal &&
              canDeleteDeals &&
              (confirmDelete ? (
                <div className="mt-3 flex items-center justify-between gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs">
                  <span className="text-red-300">{t("deletePrompt")}</span>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      onClick={() => setConfirmDelete(false)}
                      disabled={deleting}
                      className="rounded px-2 py-1 text-muted-foreground hover:bg-muted"
                    >
                      {t("cancel")}
                    </button>
                    <button
                      type="button"
                      onClick={handleDelete}
                      disabled={deleting}
                      className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-700 disabled:opacity-50"
                    >
                      {deleting ? t("deleting") : t("confirm")}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="mt-3 flex w-full items-center justify-center gap-1 text-xs text-red-400 hover:text-red-300"
                >
                  <Trash2 className="h-3 w-3" />
                  {t("deleteDeal")}
                </button>
              ))}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
