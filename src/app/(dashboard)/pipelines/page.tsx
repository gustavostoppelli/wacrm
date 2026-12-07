"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { createClient } from "@/lib/supabase/client";
import type { Pipeline, PipelineStage, Deal, Tag } from "@/types";
import { PipelineBoard } from "@/components/pipelines/pipeline-board";
import { PipelineSettings } from "@/components/pipelines/pipeline-settings";
import { DealForm } from "@/components/pipelines/deal-form";
import { PipelineAnalytics } from "@/components/pipelines/pipeline-analytics";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { DealTagPicker } from "@/components/pipelines/deal-tag-picker";
import { filterDealsByTags } from "@/lib/deals/tags";
import { GitBranch, Plus, ChevronDown, Settings, Users, Search, Filter } from "lucide-react";
import { toast } from "sonner";
import { useCan } from "@/hooks/use-can";
import { useAuth } from "@/hooks/use-auth";
import { GatedButton } from "@/components/ui/gated-button";
import { useTranslations } from "next-intl";
import { fetchAllPages } from "@/lib/pagination/fetch-all-pages";

// Pipeline creation is admin-class (settings-tier write under
// the new RLS); deal creation is operational and only requires
// agent+. The two CTAs gate on different `useCan` capabilities,
// not on different copy.

// Spec-defined seed — name and color per the product spec.
const SPEC_DEFAULT_STAGES = [
  { name: "Novo Lead", color: "#3b82f6", position: 0 }, // blue
  { name: "Primeiro Contato", color: "#6366f1", position: 1 }, // indigo
  { name: "Segundo Contato", color: "#06b6d4", position: 2 }, // cyan
  { name: "Qualificado", color: "#eab308", position: 3 }, // yellow
  { name: "Reunião Agendada", color: "#ec4899", position: 4, stageRole: "meeting_scheduled" }, // pink
  { name: "Proposta Enviada", color: "#f97316", position: 5 }, // orange
  { name: "Negociação", color: "#8b5cf6", position: 6 }, // purple
  { name: "Ganho", color: "#22c55e", position: 7 }, // green
];

export default function PipelinesPage() {
  const t = useTranslations("Pipelines.page");
  const supabase = createClient();
  const canEditSettings = useCan("edit-settings");
  const canCreateDeals = useCan("send-messages");
  const { accountId, dealTagsEnabled } = useAuth();

  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const [selectedPipelineId, setSelectedPipelineId] = useState<string>("");
  const [stages, setStages] = useState<PipelineStage[]>([]);
  const [deals, setDeals] = useState<Deal[]>([]);
  const [loading, setLoading] = useState(true);

  // "Assigned to" board filter — every account member (any role, not
  // just admin) can narrow the board down to one person's deals, or to
  // deals nobody has claimed yet ("unassigned"). `"all"` is the default
  // (no filtering).
  //
  // `deals.assigned_to` is a FK to `profiles.id` (the internal profile
  // PK, migration 002) — NOT `profiles.user_id` (the auth uid). That's
  // the opposite convention from `whatsapp_config.assigned_to` (FK to
  // auth.users.id, matched via profiles.user_id). Easy to mix up; the
  // filter value below must be `profiles.id` to ever match a deal.
  const [members, setMembers] = useState<
    { id: string; full_name: string | null; email: string | null }[]
  >([]);
  const [assigneeFilter, setAssigneeFilter] = useState<string>("all");

  // "Search deal" board filter — matches deal title, contact name, or
  // contact phone (digits only, so punctuation in what's typed or
  // stored doesn't block a match). Combines with assigneeFilter (both
  // must pass).
  const [dealSearch, setDealSearch] = useState("");

  // Tag filter (only when the account has deal tags enabled). OR match;
  // empty = no filtering. Tags are fetched only when the feature is on.
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  const [dealTagOptions, setDealTagOptions] = useState<Tag[]>([]);

  // Dialog / sheet state
  const [newPipelineOpen, setNewPipelineOpen] = useState(false);
  const [newPipelineName, setNewPipelineName] = useState("");
  const [creating, setCreating] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Deal form state is lifted here so both the top-bar "Add Deal" and
  // the per-column "+" trigger the same Sheet.
  const [dealFormOpen, setDealFormOpen] = useState(false);
  const [editingDeal, setEditingDeal] = useState<Deal | null>(null);
  const [defaultStageId, setDefaultStageId] = useState<string>("");

  // Guard against double-seeding (React StrictMode double-effect in dev).
  const seedAttempted = useRef(false);

  const loadPipelines = useCallback(async () => {
    const { data, error } = await supabase
      .from("pipelines")
      .select("*")
      // Ordem escolhida pelo usuário (migração 087); sem posição vai pro fim, por data.
      .order("position", { ascending: true, nullsFirst: false })
      .order("created_at");
    if (error) {
      console.error("Failed to load pipelines:", error.message);
      return [];
    }
    return data ?? [];
  }, [supabase]);

  const loadStages = useCallback(
    async (pipelineId: string) => {
      const { data } = await supabase
        .from("pipeline_stages")
        .select("*")
        .eq("pipeline_id", pipelineId)
        .order("position");
      return data ?? [];
    },
    [supabase],
  );

  const loadDeals = useCallback(
    async (pipelineId: string) => {
      // The database caps a single request at 1000 rows, silently, so a
      // pipeline with more deals than that came back truncated (the oldest
      // ones vanished from the board and from the analytics totals). Walk
      // the result in windows; `id` is the tie-breaker that keeps the
      // order stable between windows.
      const data = await fetchAllPages(async (from, to) => {
        const { data: page, error } = await supabase
          .from("deals")
          // contact_tags(tags(*)) embeds the contact's tags so the Kanban
          // card can show them without a second round-trip, same
          // pattern as the Inbox's CONVERSATION_SELECT. Flattened onto
          // contact.tags below (Deal/Contact's own shape has no raw
          // contact_tags field).
          // deal_tags(tags(*)) is embedded ONLY when the account has deal
          // tags enabled: accounts without the flag never touch the table
          // (and keep working before the migration that creates it).
          .select(
            dealTagsEnabled
              ? "*, contact:contacts(*, contact_tags(tags(*))), deal_tags(tags(*)), assignee:profiles!deals_assigned_to_fkey(*)"
              : "*, contact:contacts(*, contact_tags(tags(*))), assignee:profiles!deals_assigned_to_fkey(*)",
          )
          .eq("pipeline_id", pipelineId)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to);
        if (error) throw error;
        return page ?? [];
      }).catch((err) => {
        console.error("[pipelines] failed to load deals:", err);
        return [];
      });
      type RawDeal = Omit<Deal, "contact" | "tags"> & {
        contact?: (Deal["contact"] & { contact_tags?: { tags: Tag | null }[] }) | null;
        deal_tags?: { tags: Tag | null }[];
      };
      return ((data ?? []) as RawDeal[]).map((raw) => {
        const { deal_tags, ...d } = raw;
        const tagsPart = dealTagsEnabled
          ? { tags: (deal_tags ?? []).map((dt) => dt.tags).filter((t): t is Tag => t != null) }
          : {};
        if (!d.contact) return { ...d, ...tagsPart } as Deal;
        const { contact_tags, ...contact } = d.contact;
        return {
          ...d,
          ...tagsPart,
          contact: {
            ...contact,
            tags: (contact_tags ?? []).map((ct) => ct.tags).filter((t): t is Tag => t != null),
          },
        } as Deal;
      });
    },
    [supabase, dealTagsEnabled],
  );

  const seedDefaultPipeline = useCallback(async (): Promise<Pipeline | null> => {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) return null;
    // pipelines.account_id is NOT NULL post-017 with no DB default.
    if (!accountId) return null;

    const { data: pipeline, error } = await supabase
      .from("pipelines")
      .insert({ user_id: user.id, account_id: accountId, name: "Sales Pipeline" })
      .select()
      .single();

    if (error || !pipeline) {
      console.error("Failed to seed pipeline:", error?.message);
      return null;
    }

    const stagesPayload = SPEC_DEFAULT_STAGES.map((s) => ({
      pipeline_id: pipeline.id,
      name: s.name,
      color: s.color,
      position: s.position,
      stage_role: "stageRole" in s ? s.stageRole : null,
    }));
    await supabase.from("pipeline_stages").insert(stagesPayload);

    return pipeline as Pipeline;
  }, [supabase, accountId]);

  // Initial load + seed-if-empty
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      let list = await loadPipelines();

      if (list.length === 0 && !seedAttempted.current) {
        seedAttempted.current = true;
        const seeded = await seedDefaultPipeline();
        if (seeded) list = await loadPipelines();
      }

      if (cancelled) return;
      setPipelines(list);
      if (list.length > 0) {
        setSelectedPipelineId((prev) =>
          prev && list.some((p) => p.id === prev) ? prev : list[0].id,
        );
      } else {
        setSelectedPipelineId("");
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadPipelines, seedDefaultPipeline]);

  // Every account member, for the "assigned to" filter — any role can
  // read every profile row for their own account (see profiles_select
  // RLS policy), so this isn't gated behind canEditSettings.
  useEffect(() => {
    if (!accountId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMembers([]);
      return;
    }
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("profiles")
        .select("id, full_name, email")
        .eq("account_id", accountId)
        .order("full_name");
      if (!cancelled) setMembers(data ?? []);
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId, supabase]);

  useEffect(() => {
    if (!dealTagsEnabled) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDealTagOptions([]);
      setTagFilter([]);
      return;
    }
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from("tags")
        .select("*")
        .in("applies_to", ["deal", "both"])
        .order("name");
      if (!cancelled) setDealTagOptions((data ?? []) as Tag[]);
    })();
    return () => {
      cancelled = true;
    };
  }, [dealTagsEnabled, supabase]);

  // The Select's trigger doesn't derive its display text from the
  // matching SelectItem's children on its own — it must be passed
  // explicitly, or picking a member showed the raw uuid instead of
  // their name.
  const assigneeFilterLabel = useMemo(() => {
    if (assigneeFilter === "all") return t("filterAllAssignees");
    if (assigneeFilter === "unassigned") return t("filterUnassigned");
    const member = members.find((m) => m.id === assigneeFilter);
    return member?.full_name || member?.email || assigneeFilter;
  }, [assigneeFilter, members, t]);

  const filteredDeals = useMemo(() => {
    let result = deals;
    if (assigneeFilter === "unassigned") {
      result = result.filter((d) => !d.assigned_to);
    } else if (assigneeFilter !== "all") {
      result = result.filter((d) => d.assigned_to === assigneeFilter);
    }

    const query = dealSearch.trim().toLowerCase();
    if (query) {
      const digitsQuery = query.replace(/\D/g, "");
      result = result.filter((d) => {
        if (d.title?.toLowerCase().includes(query)) return true;
        if (d.contact?.name?.toLowerCase().includes(query)) return true;
        if (digitsQuery && d.contact?.phone?.replace(/\D/g, "").includes(digitsQuery)) return true;
        return false;
      });
    }

    // Applied last. Analytics shares this list, same as the assignee and
    // search filters, so the numbers always match what the board shows.
    return filterDealsByTags(result, dealTagsEnabled ? tagFilter : []);
  }, [deals, assigneeFilter, dealSearch, tagFilter, dealTagsEnabled]);

  // Load stages + deals whenever selected pipeline changes.
  // Clearing on no-selection is a legitimate sync with URL/prop
  // state; the load completion uses async setters inside promise
  // callbacks (not synchronous in the effect body).
  useEffect(() => {
    if (!selectedPipelineId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setStages([]);
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDeals([]);
      return;
    }
    let cancelled = false;
    (async () => {
      const [s, d] = await Promise.all([
        loadStages(selectedPipelineId),
        loadDeals(selectedPipelineId),
      ]);
      if (cancelled) return;
      setStages(s);
      setDeals(d);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedPipelineId, loadStages, loadDeals]);

  const refreshPipelines = useCallback(async () => {
    const list = await loadPipelines();
    setPipelines(list);
    if (list.length === 0) setSelectedPipelineId("");
    else if (!list.some((p) => p.id === selectedPipelineId))
      setSelectedPipelineId(list[0].id);
  }, [loadPipelines, selectedPipelineId]);

  const refreshStages = useCallback(async () => {
    if (!selectedPipelineId) return;
    setStages(await loadStages(selectedPipelineId));
  }, [loadStages, selectedPipelineId]);

  const refreshDeals = useCallback(async () => {
    if (!selectedPipelineId) return;
    setDeals(await loadDeals(selectedPipelineId));
  }, [loadDeals, selectedPipelineId]);

  const handleDealMoved = useCallback(
    async (dealId: string, newStageId: string) => {
      // Optimistic update — board already animated; just persist.
      setDeals((prev) =>
        prev.map((d) => (d.id === dealId ? { ...d, stage_id: newStageId } : d)),
      );
      const { error } = await supabase
        .from("deals")
        .update({ stage_id: newStageId })
        .eq("id", dealId);
      if (error) {
        toast.error(t("toastFailedMoveDeal"));
        refreshDeals();
      }
    },
    [supabase, refreshDeals, t],
  );

  const handleAddDeal = useCallback(
    (stageId?: string) => {
      setEditingDeal(null);
      setDefaultStageId(stageId ?? stages[0]?.id ?? "");
      setDealFormOpen(true);
    },
    [stages],
  );

  const handleEditDeal = useCallback((deal: Deal) => {
    setEditingDeal(deal);
    setDefaultStageId(deal.stage_id);
    setDealFormOpen(true);
  }, []);

  async function handleCreatePipeline() {
    const name = newPipelineName.trim();
    if (!name) return;
    setCreating(true);

    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      setCreating(false);
      return;
    }
    // pipelines.account_id is NOT NULL post-017 with no DB default.
    if (!accountId) {
      toast.error(t("toastNotLinkedToAccount"));
      setCreating(false);
      return;
    }

    const { data: pipeline, error } = await supabase
      .from("pipelines")
      .insert({ user_id: user.id, account_id: accountId, name })
      .select()
      .single();

    if (error || !pipeline) {
      toast.error(t("toastFailedCreatePipeline"));
      setCreating(false);
      return;
    }

    const stagesPayload = SPEC_DEFAULT_STAGES.map((s) => ({
      pipeline_id: pipeline.id,
      name: s.name,
      color: s.color,
      position: s.position,
      stage_role: "stageRole" in s ? s.stageRole : null,
    }));
    await supabase.from("pipeline_stages").insert(stagesPayload);

    setNewPipelineName("");
    setNewPipelineOpen(false);
    setSelectedPipelineId(pipeline.id);
    await refreshPipelines();
    setCreating(false);
    toast.success(t("toastPipelineCreated"));
  }

  const selectedPipeline = pipelines.find((p) => p.id === selectedPipelineId);

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div className="h-8 w-48 animate-pulse rounded bg-muted" />
          <div className="h-9 w-28 animate-pulse rounded-lg bg-muted" />
        </div>
        <div className="flex gap-3">
          {[1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="h-96 w-72 animate-pulse rounded-xl bg-muted/50" />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {/* Pipeline selector dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger
              className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground hover:bg-muted transition-colors data-[popup-open]:bg-muted"
            >
              <GitBranch className="h-4 w-4 text-primary" />
              <span className="font-semibold">
                {selectedPipeline?.name ?? t("selectPipeline")}
              </span>
              <ChevronDown className="h-4 w-4 text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="w-64 border-border bg-popover text-popover-foreground"
            >
              {pipelines.length === 0 && (
                <DropdownMenuItem disabled className="text-muted-foreground">
                  {t("noPipelinesYet")}
                </DropdownMenuItem>
              )}
              {pipelines.map((p) => (
                <DropdownMenuItem
                  key={p.id}
                  onClick={() => setSelectedPipelineId(p.id)}
                  className={
                    p.id === selectedPipelineId
                      ? "text-primary"
                      : "text-popover-foreground"
                  }
                >
                  <GitBranch className="mr-2 h-3.5 w-3.5" />
                  {p.name}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator className="bg-border" />
              {selectedPipeline && (
                <DropdownMenuItem
                  onClick={() => setSettingsOpen(true)}
                  className="text-popover-foreground"
                >
                  <Settings className="mr-2 h-3.5 w-3.5" />
                  {t("managePipelines")}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* "Assigned to" filter — open to every role, not just admin
              (see profiles_select RLS: any account member can read the
              full member list for their own account). */}
          <Select value={assigneeFilter} onValueChange={(v) => v && setAssigneeFilter(v)}>
            <SelectTrigger className="w-[180px] border-border bg-card text-foreground">
              <Users className="mr-1 h-4 w-4 text-muted-foreground" />
              <SelectValue>{assigneeFilterLabel}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filterAllAssignees")}</SelectItem>
              <SelectItem value="unassigned">{t("filterUnassigned")}</SelectItem>
              {members.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.full_name || m.email || m.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Search by deal title, contact name, or contact phone —
              combines with the "assigned to" filter above (both must
              match). */}
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={dealSearch}
              onChange={(e) => setDealSearch(e.target.value)}
              placeholder={t("searchDealPlaceholder")}
              className="w-[220px] border-border bg-card pl-8 text-foreground"
            />
          </div>

          {dealTagsEnabled && (
            <Popover>
              <PopoverTrigger
                render={
                  <Button
                    variant="outline"
                    className="shrink-0 border-border bg-card text-foreground hover:bg-muted"
                  />
                }
              >
                <Filter className="size-4 text-muted-foreground" />
                {t("filterByTags")}
                {tagFilter.length > 0 && <span>({tagFilter.length})</span>}
              </PopoverTrigger>
              <PopoverContent align="start" className="w-72 gap-2 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-popover-foreground">
                    {t("filterByTags")}
                  </span>
                  {tagFilter.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setTagFilter([])}
                      className="text-xs text-muted-foreground hover:text-foreground"
                    >
                      {t("clearTagFilter")}
                    </button>
                  )}
                </div>
                <DealTagPicker
                  tags={dealTagOptions}
                  selectedIds={tagFilter}
                  onChange={setTagFilter}
                  emptyText={t("filterTagsEmpty")}
                />
              </PopoverContent>
            </Popover>
          )}
        </div>

        <div className="flex items-center gap-2">
          <GatedButton
            variant="outline"
            canAct={canEditSettings}
            gateReason="create pipelines"
            onClick={() => setNewPipelineOpen(true)}
            className="border-border bg-card text-foreground hover:bg-muted"
          >
            <Plus className="mr-1 h-4 w-4" />
            {t("addPipeline")}
          </GatedButton>
          <GatedButton
            canAct={canCreateDeals}
            gateReason="create deals"
            disabled={!selectedPipelineId || stages.length === 0}
            onClick={() => handleAddDeal()}
            className="bg-primary text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="mr-1 h-4 w-4" />
            {t("addDeal")}
          </GatedButton>
        </div>
      </div>

      {/* Board */}
      {pipelines.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-20">
          <GitBranch className="h-12 w-12 text-muted-foreground" />
          <h3 className="mt-4 text-lg font-medium text-foreground">
            {t("noPipelinesYet")}
          </h3>
          <p className="mt-2 text-sm text-muted-foreground">
            {t("createToStartTracking")}
          </p>
          <GatedButton
            canAct={canEditSettings}
            gateReason="create pipelines"
            onClick={() => setNewPipelineOpen(true)}
            className="mt-4 bg-primary text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="mr-1 h-4 w-4" />
            {t("createPipeline")}
          </GatedButton>
        </div>
      ) : (
        <>
          <PipelineAnalytics stages={stages} deals={filteredDeals} />
          <PipelineBoard
            stages={stages}
            deals={filteredDeals}
            onDealMoved={handleDealMoved}
            onAddDeal={handleAddDeal}
            onEditDeal={handleEditDeal}
          />
        </>
      )}

      {/* New Pipeline Dialog */}
      <Dialog open={newPipelineOpen} onOpenChange={setNewPipelineOpen}>
        <DialogContent className="sm:max-w-sm bg-popover border-border">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{t("newPipeline")}</DialogTitle>
          </DialogHeader>
          <div className="py-2">
            <Label className="text-muted-foreground">{t("pipelineName")}</Label>
            <Input
              value={newPipelineName}
              onChange={(e) => setNewPipelineName(e.target.value)}
              placeholder={t("pipelineNamePlaceholder")}
              className="mt-2 bg-muted border-border text-foreground"
              onKeyDown={(e) => {
                if (e.key === "Enter") handleCreatePipeline();
              }}
            />
            <p className="mt-2 text-xs text-muted-foreground">
              {t("defaultStagesDesc")}
            </p>
          </div>
          <DialogFooter className="bg-popover/50 border-border">
            <Button
              variant="outline"
              onClick={() => setNewPipelineOpen(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t("cancel")}
            </Button>
            <Button
              onClick={handleCreatePipeline}
              disabled={creating || !newPipelineName.trim()}
              className="bg-primary text-primary-foreground hover:bg-primary/90"
            >
              {creating ? t("creating") : t("createPipelineBtn")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Pipeline Settings */}
      {selectedPipeline && (
        <PipelineSettings
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          pipeline={selectedPipeline}
          pipelines={pipelines}
          stages={stages}
          onPipelinesChanged={refreshPipelines}
          onStagesChanged={refreshStages}
          onCreateNewPipeline={() => {
            setSettingsOpen(false);
            setNewPipelineOpen(true);
          }}
        />
      )}

      {/* Deal Form (Sheet) */}
      <DealForm
        open={dealFormOpen}
        onOpenChange={setDealFormOpen}
        deal={editingDeal}
        pipelineId={selectedPipelineId}
        stages={stages}
        defaultStageId={defaultStageId}
        onSaved={refreshDeals}
      />
    </div>
  );
}
