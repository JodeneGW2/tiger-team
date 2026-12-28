import * as Layer from "effect/Layer";
import type { D1Database } from "@tiger/core/d1-types";
import { AdminCallStore } from "./admin-call-store.ts";
import { AdminHistoryStore } from "./admin-history-store.ts";
import { AdminPlanStore } from "./admin-plan-store.ts";
import { AdminStore } from "./admin-store.ts";
import { AddonCalendarStore } from "./addon-calendar-store.ts";
import { AddonDiagnosticsStore } from "./addon-diagnostics-store.ts";
import { AddonReportStore } from "./addon-report-store.ts";
import { AddonSettlementStore } from "./addon-settlement-store.ts";
import { AddonStore } from "./addon-store.ts";
import { AddonSyncStore } from "./addon-sync-store.ts";
import { AgentHintStore } from "./agent-hint-store.ts";
import { AgentRequestStore } from "./agent-request-store.ts";
import { AgentRunQuotaStore } from "./agent-run-quota-store.ts";
import { AgentUsageStore } from "./agent-usage-store.ts";
import { ApplicationJobStore } from "./application-job-store.ts";
import { ApplicationStore } from "./application-store.ts";
import { AuctionStore } from "./auction-store.ts";
import { ApprovalStore } from "./approval-store.ts";
import { AuditOutboxStore } from "./audit-outbox-store.ts";
import { AutocompleteStore } from "./autocomplete-store.ts";
import { BotHistoryStore } from "./bot-history-store.ts";
import { BotLogStore } from "./bot-log-store.ts";
import { ChannelContextStore } from "./channel-context-store.ts";
import { ChannelPostStore } from "./channel-post-store.ts";
import { CharacterGearStore } from "./character-gear-store.ts";
import { OfficerDmStore } from "./officer-dm-store.ts";
import { BountyStore } from "./bounty-store.ts";
import { CharacterStore } from "./character-store.ts";
import { CraftStore } from "./craft-store.ts";
import { DeliveryStore } from "./delivery-store.ts";
import { DiscordAdminSnapshotStore } from "./discord-admin-snapshot-store.ts";
import { EventAccessStore } from "./event-access-store.ts";
import { EventCalendarStore } from "./event-calendar-store.ts";
import { EventIndexStore } from "./event-index-store.ts";
import { EventProjectionStore } from "./event-projection-store.ts";
import { EventRaidStore } from "./event-raid-store.ts";
import { EventRepeatStore } from "./event-repeat-store.ts";
import { EventRosterStore } from "./event-roster-store.ts";
import { EventSeriesStore } from "./event-series-store.ts";
import { EffectStore } from "./effect-store.ts";
import { FunnelStore } from "./funnel-store.ts";
import { GearStore } from "./gear-store.ts";
import { GuildFactsStore } from "./guild-facts-store.ts";
import { GuildSyncStore } from "./guild-sync-store.ts";
import { HealthStore } from "./health-store.ts";
import { JobsStore } from "./jobs-store.ts";
import { LegendaryActionsStore } from "./legendary-actions-store.ts";
import { LegendaryEvidenceStore } from "./legendary-evidence-store.ts";
import { LegendaryPositionsStore } from "./legendary-positions-store.ts";
import { LegendaryReconciliationStore } from "./legendary-reconciliation-store.ts";
import { LegendarySnapshotStore } from "./legendary-snapshot-store.ts";
import { LogBudgetStore } from "./log-budget-store.ts";
import { LogReportStore } from "./log-report-store.ts";
import { LootRecordsStore } from "./loot-records-store.ts";
import { LootBoardStore } from "./loot-board-store.ts";
import { LootViewStore } from "./loot-view-store.ts";
import { MemberGoalStore } from "./member-goal-store.ts";
import { MemberCommandStore } from "./member-command-store.ts";
import { MemberKeyStore } from "./member-key-store.ts";
import { MembershipStore } from "./membership-store.ts";
import { ModelUsageStore } from "./model-usage-store.ts";
import { NewsStore } from "./news-store.ts";
import { OperationJournalStore } from "./operation-journal-store.ts";
import { PlannerStore } from "./planner-store.ts";
import { PatchStore } from "./patch-store.ts";
import { PostOnceStore } from "./post-once-store.ts";
import { PreparationStore } from "./preparation-store.ts";
import { PrepDraftStore } from "./prep-draft-store.ts";
import { ProfessionForumStore } from "./profession-forum-store.ts";
import { ProfessionStore } from "./profession-store.ts";
import { PublicStore } from "./public-store.ts";
import { PullStore } from "./pull-store.ts";
import { QmItemsStore } from "./qm-items-store.ts";
import { QuartermasterStore } from "./quartermaster-store.ts";
import { RaidCommandStore } from "./raid-command-store.ts";
import { RaidJobStore } from "./raid-job-store.ts";
import { RaidSnapshotStore } from "./raid-snapshot-store.ts";
import { RaidStore } from "./raid-store.ts";
import { RaidViewStore } from "./raid-view-store.ts";
import { ReconciliationStore } from "./reconciliation-store.ts";
import { ReminderStore } from "./reminder-store.ts";
import { ReplyStore } from "./reply-store.ts";
import { RequestCancelStore } from "./request-cancel-store.ts";
import { RequestStore } from "./request-store.ts";
import { ResearchStore } from "./research-store.ts";
import { RoleStore } from "./role-store.ts";
import { RosterCardStore } from "./roster-card-store.ts";
import { RosterNameStore } from "./roster-name-store.ts";
import { RosterStore } from "./roster-store.ts";
import { RunStore } from "./run-store.ts";
import { SeatsStore } from "./seats-store.ts";
import { SignupStore } from "./signup-store.ts";
import { StrategyAccessStore } from "./strategy-access-store.ts";
import { StrategyStore } from "./strategy-store.ts";
import { SurveyForumStore } from "./survey-forum-store.ts";
import { SurveyStore } from "./survey-store.ts";
import { SettingsStore } from "./settings-store.ts";
import { TalentStore } from "./talent-store.ts";
import { TickScheduleStore } from "./tick-schedule-store.ts";
import { WorkOrderStore } from "./work-order-store.ts";
import { TrialStore } from "./trial-store.ts";
import { WclTokenStore } from "./wcl-token-store.ts";

export interface StoreBindings {
  readonly DB: D1Database;
}

export const botStoresLayer = (bindings: StoreBindings) => {
  const jobs = JobsStore.layer(bindings.DB);
  const memberKey = MemberKeyStore.layer(bindings.DB);
  const rosterName = RosterNameStore.layer(bindings.DB).pipe(Layer.provide(memberKey));
  const craft = CraftStore.layer(bindings.DB).pipe(Layer.provide(rosterName));
  const talent = TalentStore.layer(bindings.DB).pipe(Layer.provide(Layer.mergeAll(memberKey, rosterName, craft)));
  const characterGear = CharacterGearStore.layer(bindings.DB).pipe(Layer.provide(Layer.mergeAll(memberKey, craft)));
  const memberCommand = MemberCommandStore.layer(bindings.DB).pipe(Layer.provide(talent));
  const seats = SeatsStore.layer(bindings.DB);
  const publicStore = PublicStore.layer(bindings.DB).pipe(Layer.provide(seats));

  return Layer.mergeAll(
    AdminCallStore.layer(bindings.DB),
    AdminHistoryStore.layer(bindings.DB),
    AdminPlanStore.layer(bindings.DB),
    AdminStore.layer(bindings.DB),
    AddonCalendarStore.layer(bindings.DB),
    AddonDiagnosticsStore.layer(bindings.DB),
    AddonReportStore.layer(bindings.DB),
    AddonSettlementStore.layer(bindings.DB),
    AddonStore.layer(bindings.DB),
    AddonSyncStore.layer(bindings.DB),
    AgentHintStore.layer(bindings.DB),
    AgentRequestStore.layer(bindings.DB),
    AgentRunQuotaStore.layer(bindings.DB),
    AgentUsageStore.layer(bindings.DB),
    ApplicationJobStore.layer(bindings.DB),
    ApplicationStore.layer(bindings.DB),
    AuctionStore.layer(bindings.DB),
    ApprovalStore.layer(bindings.DB),
    AuditOutboxStore.layer(bindings.DB),
    AutocompleteStore.layer(bindings.DB),
    BotHistoryStore.layer(bindings.DB),
    BotLogStore.layer(bindings.DB),
    ChannelContextStore.layer(bindings.DB),
    ChannelPostStore.layer(bindings.DB),
    OfficerDmStore.layer(bindings.DB),
    BountyStore.layer(bindings.DB),
    CharacterStore.layer(bindings.DB),
    characterGear,
    craft,
    DeliveryStore.layer(bindings.DB),
    DiscordAdminSnapshotStore.layer(bindings.DB),
    EventAccessStore.layer(bindings.DB),
    EventCalendarStore.layer(bindings.DB),
    EventIndexStore.layer(bindings.DB),
    EventProjectionStore.layer(bindings.DB),
    EventRaidStore.layer(bindings.DB),
    EventRepeatStore.layer(bindings.DB),
    EventRosterStore.layer(bindings.DB),
    EventSeriesStore.layer(bindings.DB),
    EffectStore.layer(bindings.DB),
    FunnelStore.layer(bindings.DB),
    GearStore.layer(bindings.DB),
    GuildFactsStore.layer(bindings.DB),
    GuildSyncStore.layer(bindings.DB),
    HealthStore.layer(bindings.DB),
    LegendaryActionsStore.layer(bindings.DB),
    LegendaryEvidenceStore.layer(bindings.DB),
    LegendaryPositionsStore.layer(bindings.DB),
    LegendaryReconciliationStore.layer(bindings.DB),
    LegendarySnapshotStore.layer(bindings.DB),
    LogBudgetStore.layer(bindings.DB),
    LogReportStore.layer(bindings.DB),
    MemberGoalStore.layer(bindings.DB),
    LootRecordsStore.layer(bindings.DB),
    LootBoardStore.layer(bindings.DB),
    LootViewStore.layer(bindings.DB),
    memberCommand,
    memberKey,
    MembershipStore.layer(bindings.DB),
    ModelUsageStore.layer(bindings.DB),
    NewsStore.layer(bindings.DB),
    OperationJournalStore.layer(bindings.DB),
    PlannerStore.layer(bindings.DB),
    PatchStore.layer(bindings.DB),
    PostOnceStore.layer(bindings.DB),
    PreparationStore.layer(bindings.DB),
    PrepDraftStore.layer(bindings.DB),
    ProfessionForumStore.layer(bindings.DB),
    ProfessionStore.layer(bindings.DB),
    publicStore,
    PullStore.layer(bindings.DB),
    QmItemsStore.layer(bindings.DB),
    QuartermasterStore.layer(bindings.DB),
    RaidCommandStore.layer(bindings.DB),
    RaidJobStore.layer(bindings.DB),
    RaidSnapshotStore.layer(bindings.DB),
    RaidStore.layer(bindings.DB),
    RaidViewStore.layer(bindings.DB),
    ReconciliationStore.layer(bindings.DB),
    ReminderStore.layer(bindings.DB),
    ReplyStore.layer(bindings.DB),
    RequestCancelStore.layer(bindings.DB),
    RequestStore.layer(bindings.DB),
    ResearchStore.layer(bindings.DB),
    RoleStore.layer(bindings.DB),
    RosterCardStore.layer(bindings.DB),
    rosterName,
    RosterStore.layer(bindings.DB),
    RunStore.layer(bindings.DB),
    seats,
    SignupStore.layer(bindings.DB),
    StrategyAccessStore.layer(bindings.DB),
    StrategyStore.layer(bindings.DB),
    SurveyForumStore.layer(bindings.DB),
    SurveyStore.layer(bindings.DB),
    SettingsStore.layer(bindings.DB),
    talent,
    TickScheduleStore.layer(bindings.DB),
    WorkOrderStore.layer(bindings.DB),
    TrialStore.layer(bindings.DB),
    WclTokenStore.layer(bindings.DB),
  ).pipe(Layer.provideMerge(jobs));
};

export type BotStores = Layer.Success<ReturnType<typeof botStoresLayer>>;
