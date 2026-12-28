import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { D1Database } from "@tiger/core/d1-types";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AddonDiagnosticsStore } from "../src/stores/addon-diagnostics-store.ts";
import { AddonReportStore } from "../src/stores/addon-report-store.ts";
import { AddonSettlementStore } from "../src/stores/addon-settlement-store.ts";
import { AddonStore } from "../src/stores/addon-store.ts";
import { AddonSyncStore } from "../src/stores/addon-sync-store.ts";
import { AdminCallStore } from "../src/stores/admin-call-store.ts";
import { AdminHistoryStore } from "../src/stores/admin-history-store.ts";
import { AdminPlanStore } from "../src/stores/admin-plan-store.ts";
import { AdminStore } from "../src/stores/admin-store.ts";
import { AgentHintStore } from "../src/stores/agent-hint-store.ts";
import { AgentRequestStore } from "../src/stores/agent-request-store.ts";
import { AgentRunQuotaStore } from "../src/stores/agent-run-quota-store.ts";
import { AgentUsageStore } from "../src/stores/agent-usage-store.ts";
import { ApplicationJobStore } from "../src/stores/application-job-store.ts";
import { ApplicationStore } from "../src/stores/application-store.ts";
import { AuctionStore } from "../src/stores/auction-store.ts";
import { ApprovalStore } from "../src/stores/approval-store.ts";
import { AuditOutboxStore } from "../src/stores/audit-outbox-store.ts";
import { AutocompleteStore } from "../src/stores/autocomplete-store.ts";
import { BotHistoryStore } from "../src/stores/bot-history-store.ts";
import { BotLogStore } from "../src/stores/bot-log-store.ts";
import { ChannelContextStore } from "../src/stores/channel-context-store.ts";
import { ChannelPostStore } from "../src/stores/channel-post-store.ts";
import { BountyStore } from "../src/stores/bounty-store.ts";
import { CharacterStore } from "../src/stores/character-store.ts";
import { CraftStore } from "../src/stores/craft-store.ts";
import { entryRuntime } from "../src/stores/d1.ts";
import { DeliveryStore } from "../src/stores/delivery-store.ts";
import { DiscordAdminSnapshotStore } from "../src/stores/discord-admin-snapshot-store.ts";
import { FunnelStore } from "../src/stores/funnel-store.ts";
import { GearStore } from "../src/stores/gear-store.ts";
import { EffectStore } from "../src/stores/effect-store.ts";
import { GuildFactsStore } from "../src/stores/guild-facts-store.ts";
import { GuildSyncStore } from "../src/stores/guild-sync-store.ts";
import { HealthStore } from "../src/stores/health-store.ts";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { LegendaryActionsStore } from "../src/stores/legendary-actions-store.ts";
import { LegendaryEvidenceStore } from "../src/stores/legendary-evidence-store.ts";
import { LegendaryPositionsStore } from "../src/stores/legendary-positions-store.ts";
import { LegendaryReconciliationStore } from "../src/stores/legendary-reconciliation-store.ts";
import { LegendarySnapshotStore } from "../src/stores/legendary-snapshot-store.ts";
import { LogBudgetStore } from "../src/stores/log-budget-store.ts";
import { LogReportStore } from "../src/stores/log-report-store.ts";
import { WclTokenStore } from "../src/stores/wcl-token-store.ts";
import { LootRecordsStore } from "../src/stores/loot-records-store.ts";
import { LootBoardStore } from "../src/stores/loot-board-store.ts";
import { LootViewStore } from "../src/stores/loot-view-store.ts";
import { MemberCommandStore } from "../src/stores/member-command-store.ts";
import { MemberKeyStore } from "../src/stores/member-key-store.ts";
import { MembershipStore } from "../src/stores/membership-store.ts";
import { ModelUsageStore } from "../src/stores/model-usage-store.ts";
import { NewsStore } from "../src/stores/news-store.ts";
import { OperationJournalStore } from "../src/stores/operation-journal-store.ts";
import { PlannerStore } from "../src/stores/planner-store.ts";
import { PatchStore } from "../src/stores/patch-store.ts";
import { PostOnceStore } from "../src/stores/post-once-store.ts";
import { PreparationStore } from "../src/stores/preparation-store.ts";
import { PrepDraftStore } from "../src/stores/prep-draft-store.ts";
import { ProfessionForumStore } from "../src/stores/profession-forum-store.ts";
import { ProfessionStore } from "../src/stores/profession-store.ts";
import { PublicStore } from "../src/stores/public-store.ts";
import { PullStore } from "../src/stores/pull-store.ts";
import { QmItemsStore } from "../src/stores/qm-items-store.ts";
import { QuartermasterStore } from "../src/stores/quartermaster-store.ts";
import { RaidCommandStore } from "../src/stores/raid-command-store.ts";
import { RaidJobStore } from "../src/stores/raid-job-store.ts";
import { RaidSnapshotStore } from "../src/stores/raid-snapshot-store.ts";
import { RaidStore } from "../src/stores/raid-store.ts";
import { RaidViewStore } from "../src/stores/raid-view-store.ts";
import { ReconciliationStore } from "../src/stores/reconciliation-store.ts";
import { ReminderStore } from "../src/stores/reminder-store.ts";
import { ReplyStore } from "../src/stores/reply-store.ts";
import { RequestCancelStore } from "../src/stores/request-cancel-store.ts";
import { RequestStore } from "../src/stores/request-store.ts";
import { ResearchStore } from "../src/stores/research-store.ts";
import { RoleStore } from "../src/stores/role-store.ts";
import { RosterCardStore } from "../src/stores/roster-card-store.ts";
import { RosterNameStore } from "../src/stores/roster-name-store.ts";
import { RosterStore } from "../src/stores/roster-store.ts";
import { RunStore } from "../src/stores/run-store.ts";
import { SeatsStore } from "../src/stores/seats-store.ts";
import { SignupStore } from "../src/stores/signup-store.ts";
import { StrategyAccessStore } from "../src/stores/strategy-access-store.ts";
import { StrategyStore } from "../src/stores/strategy-store.ts";
import { SurveyForumStore } from "../src/stores/survey-forum-store.ts";
import { SurveyStore } from "../src/stores/survey-store.ts";
import { SettingsStore } from "../src/stores/settings-store.ts";
import { TalentStore } from "../src/stores/talent-store.ts";
import { TickScheduleStore } from "../src/stores/tick-schedule-store.ts";
import { WorkOrderStore } from "../src/stores/work-order-store.ts";
import { TrialStore } from "../src/stores/trial-store.ts";

export interface StoreCounts {
  calls: number;
  acquisitions: number;
  releases: number;
  readonly runtimes: Set<Layer.MemoMap>;
}

export function trackLayer<A, R>(
  t: TestContext,
  store: { readonly layer: (db: D1Database) => Layer.Layer<A, never, R> },
  runtimes: Set<Layer.MemoMap>,
  all: StoreCounts[],
): StoreCounts {
  const counts: StoreCounts = { calls: 0, acquisitions: 0, releases: 0, runtimes: new Set<Layer.MemoMap>() };
  const original = store.layer.bind(store);

  t.mock.method(store, "layer", (db: D1Database) => {
    counts.calls += 1;

    const probe = Layer.effectDiscard(
      Effect.gen(function* () {
        const memoMap = yield* Layer.CurrentMemoMap;

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            runtimes.add(memoMap);
            counts.runtimes.add(memoMap);
            counts.acquisitions += 1;
          }),
          () => Effect.sync(() => { counts.releases += 1; }),
        );
      }),
    );

    return Layer.merge(original(db), probe);
  });

  all.push(counts);

  return counts;
}

export function trackRuntimeOpens(t: TestContext) {
  const lifecycle = { opens: 0, disposes: 0 };
  const originalOpen = entryRuntime.open;

  t.mock.method(entryRuntime, "open", <R>(layer: Layer.Layer<R>) => {
    lifecycle.opens += 1;
    const runtime = originalOpen(layer);
    const originalDispose = runtime.dispose.bind(runtime);
    const disposed = { done: false };

    t.mock.method(runtime, "dispose", async () => {
      if (!disposed.done) {
        disposed.done = true;
        lifecycle.disposes += 1;
      }

      return originalDispose();
    });

    return runtime;
  });

  return {
    get opens(): number { return lifecycle.opens; },
    get disposes(): number { return lifecycle.disposes; },
    reset(): void {
      lifecycle.opens = 0;
      lifecycle.disposes = 0;
    },
  };
}

export function trackAllStores(t: TestContext) {
  const runtimes = new Set<Layer.MemoMap>();
  const all: StoreCounts[] = [];
  const lifecycle = trackRuntimeOpens(t);

  return {
    runtimes,
    get opens(): number { return lifecycle.opens; },
    get disposes(): number { return lifecycle.disposes; },
    addonDiagnostics: trackLayer(t, AddonDiagnosticsStore, runtimes, all),
    addonReport: trackLayer(t, AddonReportStore, runtimes, all),
    addonSettlement: trackLayer(t, AddonSettlementStore, runtimes, all),
    addon: trackLayer(t, AddonStore, runtimes, all),
    addonSync: trackLayer(t, AddonSyncStore, runtimes, all),
    admin: trackLayer(t, AdminStore, runtimes, all),
    adminCall: trackLayer(t, AdminCallStore, runtimes, all),
    adminHistory: trackLayer(t, AdminHistoryStore, runtimes, all),
    adminPlan: trackLayer(t, AdminPlanStore, runtimes, all),
    agentHint: trackLayer(t, AgentHintStore, runtimes, all),
    agentRequest: trackLayer(t, AgentRequestStore, runtimes, all),
    agentRunQuota: trackLayer(t, AgentRunQuotaStore, runtimes, all),
    agentUsage: trackLayer(t, AgentUsageStore, runtimes, all),
    applicationJob: trackLayer(t, ApplicationJobStore, runtimes, all),
    application: trackLayer(t, ApplicationStore, runtimes, all),
    auction: trackLayer(t, AuctionStore, runtimes, all),
    approval: trackLayer(t, ApprovalStore, runtimes, all),
    audit: trackLayer(t, AuditOutboxStore, runtimes, all),
    autocomplete: trackLayer(t, AutocompleteStore, runtimes, all),
    botHistory: trackLayer(t, BotHistoryStore, runtimes, all),
    botLog: trackLayer(t, BotLogStore, runtimes, all),
    channelContext: trackLayer(t, ChannelContextStore, runtimes, all),
    channelPost: trackLayer(t, ChannelPostStore, runtimes, all),
    bounty: trackLayer(t, BountyStore, runtimes, all),
    character: trackLayer(t, CharacterStore, runtimes, all),
    craft: trackLayer(t, CraftStore, runtimes, all),
    delivery: trackLayer(t, DeliveryStore, runtimes, all),
    snapshot: trackLayer(t, DiscordAdminSnapshotStore, runtimes, all),
    funnel: trackLayer(t, FunnelStore, runtimes, all),
    gear: trackLayer(t, GearStore, runtimes, all),
    effect: trackLayer(t, EffectStore, runtimes, all),
    guildFacts: trackLayer(t, GuildFactsStore, runtimes, all),
    guildSync: trackLayer(t, GuildSyncStore, runtimes, all),
    health: trackLayer(t, HealthStore, runtimes, all),
    jobs: trackLayer(t, JobsStore, runtimes, all),
    legendaryActions: trackLayer(t, LegendaryActionsStore, runtimes, all),
    legendaryEvidence: trackLayer(t, LegendaryEvidenceStore, runtimes, all),
    legendaryPositions: trackLayer(t, LegendaryPositionsStore, runtimes, all),
    legendaryReconciliation: trackLayer(t, LegendaryReconciliationStore, runtimes, all),
    legendarySnapshot: trackLayer(t, LegendarySnapshotStore, runtimes, all),
    logBudget: trackLayer(t, LogBudgetStore, runtimes, all),
    logReport: trackLayer(t, LogReportStore, runtimes, all),
    wclToken: trackLayer(t, WclTokenStore, runtimes, all),
    lootRecords: trackLayer(t, LootRecordsStore, runtimes, all),
    lootBoard: trackLayer(t, LootBoardStore, runtimes, all),
    lootView: trackLayer(t, LootViewStore, runtimes, all),
    memberCommand: trackLayer(t, MemberCommandStore, runtimes, all),
    memberKey: trackLayer(t, MemberKeyStore, runtimes, all),
    membership: trackLayer(t, MembershipStore, runtimes, all),
    modelUsage: trackLayer(t, ModelUsageStore, runtimes, all),
    news: trackLayer(t, NewsStore, runtimes, all),
    journal: trackLayer(t, OperationJournalStore, runtimes, all),
    planner: trackLayer(t, PlannerStore, runtimes, all),
    patch: trackLayer(t, PatchStore, runtimes, all),
    postOnce: trackLayer(t, PostOnceStore, runtimes, all),
    preparation: trackLayer(t, PreparationStore, runtimes, all),
    prepDraft: trackLayer(t, PrepDraftStore, runtimes, all),
    profession: trackLayer(t, ProfessionStore, runtimes, all),
    professionForum: trackLayer(t, ProfessionForumStore, runtimes, all),
    public: trackLayer(t, PublicStore, runtimes, all),
    pull: trackLayer(t, PullStore, runtimes, all),
    qmItems: trackLayer(t, QmItemsStore, runtimes, all),
    quartermaster: trackLayer(t, QuartermasterStore, runtimes, all),
    raidCommand: trackLayer(t, RaidCommandStore, runtimes, all),
    raidJob: trackLayer(t, RaidJobStore, runtimes, all),
    raidSnapshot: trackLayer(t, RaidSnapshotStore, runtimes, all),
    raid: trackLayer(t, RaidStore, runtimes, all),
    raidView: trackLayer(t, RaidViewStore, runtimes, all),
    reconciliation: trackLayer(t, ReconciliationStore, runtimes, all),
    reminder: trackLayer(t, ReminderStore, runtimes, all),
    reply: trackLayer(t, ReplyStore, runtimes, all),
    requestCancel: trackLayer(t, RequestCancelStore, runtimes, all),
    request: trackLayer(t, RequestStore, runtimes, all),
    research: trackLayer(t, ResearchStore, runtimes, all),
    role: trackLayer(t, RoleStore, runtimes, all),
    rosterCard: trackLayer(t, RosterCardStore, runtimes, all),
    rosterName: trackLayer(t, RosterNameStore, runtimes, all),
    roster: trackLayer(t, RosterStore, runtimes, all),
    run: trackLayer(t, RunStore, runtimes, all),
    seats: trackLayer(t, SeatsStore, runtimes, all),
    signup: trackLayer(t, SignupStore, runtimes, all),
    strategyAccess: trackLayer(t, StrategyAccessStore, runtimes, all),
    strategy: trackLayer(t, StrategyStore, runtimes, all),
    surveyForum: trackLayer(t, SurveyForumStore, runtimes, all),
    survey: trackLayer(t, SurveyStore, runtimes, all),
    settings: trackLayer(t, SettingsStore, runtimes, all),
    talent: trackLayer(t, TalentStore, runtimes, all),
    tick: trackLayer(t, TickScheduleStore, runtimes, all),
    workOrder: trackLayer(t, WorkOrderStore, runtimes, all),
    trial: trackLayer(t, TrialStore, runtimes, all),
    assertOpens(expected: number, label = "runtime opens"): void {
      assert.equal(lifecycle.opens, expected, label);
      this.assertAllReleased();
    },
    assertAllReleased(): void {
      assert.equal(lifecycle.disposes, lifecycle.opens);

      for (const counts of all) {
        assert.equal(counts.releases, counts.acquisitions);
      }
    },
    totalCalls(): number {
      return all.reduce((sum, counts) => sum + counts.calls, 0);
    },
    maxCalls(): number {
      return all.reduce((peak, counts) => Math.max(peak, counts.calls), 0);
    },
    reset(): void {
      runtimes.clear();
      lifecycle.reset();

      for (const counts of all) {
        counts.calls = 0;
        counts.acquisitions = 0;
        counts.releases = 0;
        counts.runtimes.clear();
      }
    },
  };
}
