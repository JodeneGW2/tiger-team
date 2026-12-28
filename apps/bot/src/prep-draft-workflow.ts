import { generatePrepPlan, type PrepGenerationEnv } from "./prep-generation.ts";
import { WorkflowEntrypoint } from "cloudflare:workers";
import { Temporal } from "@js-temporal/polyfill";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createDiscordGlobalLimit, postOnce, withDiscordGlobalLimit } from "@tiger/core/discord";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { adminDiscord } from "./discord-admin-http.ts";
import { discordMessages, standalonePostOnceLedger } from "./discord-rest.ts";
import { prepDraftButtons } from "./prep-draft-approval.ts";
import type { PreparationEnv } from "./preparation-commands.ts";
import { draftHeader, readPrepRoster, type PrepSource, type PrepPlanContext } from "./prep-plan.ts";
import type { D1Database } from "@tiger/core/d1-types";
import { ApprovalStore } from "./stores/approval-store.ts";
import { D1Failed, enterStores, type EntryRun } from "./stores/d1.ts";
import { ModelUsageStore } from "./stores/model-usage-store.ts";
import { PostOnceStore } from "./stores/post-once-store.ts";
import { PrepDraftStore, type PrepDraftRaidRow } from "./stores/prep-draft-store.ts";

interface PrepDraftEnv extends PrepGenerationEnv, Pick<PreparationEnv, "ASSETS" | "FILES" | "FORM_SECRET" | "DISCORD_BOT_TOKEN" | "DISCORD_APPLICATION_ID" | "DISCORD_GUILD_ID"> {
  readonly DB: D1Database;
  readonly PUBLIC_SITE_ORIGIN: string;
  readonly DISCORD_RAID_LEADERSHIP_CHANNEL_ID?: string;
}

const AI_STEP = { retries: { limit: 1, delay: "10 seconds", backoff: "constant" }, timeout: "3 minutes" } as const;

const siteSchema = Schema.Array(Schema.Struct({
  title: Schema.String,
  url: Schema.String.check(Schema.isStartingWith("/"), Schema.makeFilter(url => !url.startsWith("//"))),
  text: Schema.String,
})).check(Schema.isMaxLength(200));

const decodeSite = Schema.decodeUnknownOption(siteSchema);

export interface PrepDraftParams { readonly id: string; readonly raidId: number; readonly actorId: string; readonly now: string }

export interface PrepDraftResult { readonly status: "ready" | "failed" }

interface Gathered extends PrepPlanContext {
  readonly raid: PrepDraftRaidRow;
  readonly bosses: readonly string[];
}

async function gather(env: PrepDraftEnv, raidId: number, stores: EntryRun<PrepDraftStore>): Promise<Gathered> {
  const raid = await stores(Effect.flatMap(PrepDraftStore, store => store.readActiveRaid(raidId)));

  if (raid === null) throw new Error("Raid not found");

  const bosses = await stores(Effect.flatMap(PrepDraftStore, store => store.listRaidBosses(raidId)));
  const roster = await stores(readPrepRoster(raidId));

  const from = Temporal.Instant.from(raid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
  const to = Temporal.Instant.from(raid.ends_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();

  const { absences, docs } = await stores(Effect.gen(function* () {
    const store = yield* PrepDraftStore;
    const absenceRows = yield* store.listAbsences(to, from);
    const docRows = yield* store.listKnowledgeDocSources();

    return { absences: absenceRows, docs: docRows };
  }));

  const sources: PrepSource[] = [];
  let site: Option.Option<typeof siteSchema.Type> = Option.none();

  try {
    const response = await env.ASSETS.fetch(new Request("https://assets.local/kb.json"));

    if (response.ok) site = decodeSite(await response.json());
  } catch {
    site = Option.none();
  }

  for (const doc of docs) {
    try {
      const object = await env.FILES.get(doc.body_r2_key);

      if (object !== null) sources.push({ title: doc.title, url: /^https?:\/\//u.test(doc.source) ? doc.source : null, text: (await object.text()).slice(0, 900) });
    } catch {
      continue;
    }
  }

  if (Option.isSome(site)) {
    for (const entry of site.value) sources.push({ title: entry.title, url: new URL(entry.url, env.PUBLIC_SITE_ORIGIN).href, text: entry.text.slice(0, 900) });
  }

  return { raid, bosses, roster, absences, sources: sources.slice(0, 65) };
}

type PrepDraftStepStores = PrepDraftStore | ApprovalStore | ModelUsageStore | PostOnceStore;

const FAILED_DRAFT = "The assistant couldn't make a prep draft. Write the plan yourself with `/raid plan`.";

async function draftCard(env: PrepDraftEnv, id: string, content: string, body?: string) {
  return {
    content: content.slice(0, 1_950),
    embeds: [{ description: body?.slice(0, 4_096) ?? "Draft status" }],
    components: body === undefined ? [] : await prepDraftButtons(id, 1, env.FORM_SECRET),
    allowed_mentions: { parse: [] },
  };
}

type DraftCard = Awaited<ReturnType<typeof draftCard>>;

function leadershipChannel(env: PrepDraftEnv): string {
  const channelId = env.DISCORD_RAID_LEADERSHIP_CHANNEL_ID;

  if (channelId === undefined) throw new Error("Leadership channel unavailable");

  return channelId;
}

async function postDraft(
  env: PrepDraftEnv,
  id: string,
  message: DraftCard,
  stores: EntryRun<PrepDraftStepStores>,
): Promise<string> {
  const channelId = leadershipChannel(env);
  const jobKey = `prep-draft-card:${id}`;
  const ledger = standalonePostOnceLedger(() => new Date().toISOString());
  const transport = discordMessages(env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()));
  const ref = await stores(Effect.mapError(postOnce({ jobId: jobKey, jobKey, channelId, message }, { ledger, transport, botUserId: env.DISCORD_APPLICATION_ID }), cause => new D1Failed({ operation: "prep-draft.leadershipPost", cause })));
  const [, messageId] = ref.split(":");

  if (messageId === undefined || messageId.length === 0) throw new Error("Leadership post failed");

  return messageId;
}

async function editDraft(
  env: PrepDraftEnv,
  messageId: string,
  message: DraftCard,
  stores: EntryRun<PrepDraftStepStores>,
): Promise<void> {
  const path = `/channels/${leadershipChannel(env)}/messages/${messageId}`;
  const edit = adminDiscord(env, withDiscordGlobalLimit(fetch, createDiscordGlobalLimit()), path, "PATCH", { ...message });

  await stores(Effect.mapError(edit, cause => new D1Failed({ operation: "prep-draft.leadershipEdit", cause })));
}

const inStep = <A>(
  db: D1Database,
  run: (stores: EntryRun<PrepDraftStepStores>) => Promise<A>,
): Promise<A> =>
  enterStores(() => Layer.mergeAll(PrepDraftStore.layer(db), ApprovalStore.layer(db), ModelUsageStore.layer(db), PostOnceStore.layer(db)), undefined, run);

export async function runPrepDraftWorkflow(
  env: PrepDraftEnv,
  event: Readonly<WorkflowEvent<PrepDraftParams>>,
  step: WorkflowStep,
): Promise<PrepDraftResult> {
  const params = event.payload;
  const workflowId = event.instanceId;
  const ownsRun = (stores: EntryRun<PrepDraftStepStores>) => stores(Effect.flatMap(PrepDraftStore, store => store.ownsPendingRun(params.id, workflowId)));

  const gathered = await step.do("gather prep sources", () => inStep(env.DB, stores => gather(env, params.raidId, stores)));
  const plan = await step.do("draft prep plan", AI_STEP, () => inStep(env.DB, stores => stores(generatePrepPlan(env, params, gathered))));

  if (plan === null) {
    const card = () => draftCard(env, params.id, FAILED_DRAFT);

    const saved = await step.do("report draft failure", () => inStep(env.DB, async stores => {
      if (!(await ownsRun(stores))) return null;
      const messageId = await postDraft(env, params.id, await card(), stores);
      const marked = await stores(Effect.flatMap(PrepDraftStore, store => store.markFailed(params.id, messageId, new Date().toISOString(), workflowId)));

      return marked ? messageId : null;
    }));

    if (saved !== null) await step.do("show the failure on its card", () => inStep(env.DB, async stores => editDraft(env, saved, await card(), stores)));

    return { status: "failed" };
  }

  const card = () => draftCard(env, params.id, draftHeader(gathered.raid.title, gathered.raid.starts_at), plan.body);

  const saved = await step.do("post draft for review", () => inStep(env.DB, async stores => {
    if (!(await ownsRun(stores))) return null;
    const messageId = await postDraft(env, params.id, await card(), stores);

    const marked = await stores(Effect.flatMap(PrepDraftStore, store => store.markReady({
      id: params.id,
      body: plan.body,
      bossPlansJson: JSON.stringify(plan.details),
      assignedMemberIdsJson: JSON.stringify(plan.assignedMemberIds),
      removedJson: JSON.stringify(plan.removed),
      messageId,
      now: new Date().toISOString(),
      workflowId,
    })));

    return marked ? messageId : null;
  }));

  if (saved !== null) {
    await step.do("show the plan on its card", () => inStep(env.DB, async stores => {
      if (await stores(Effect.flatMap(ApprovalStore, store => store.isDraftReadyAtRevision(params.id, 1)))) await editDraft(env, saved, await card(), stores);
    }));
  }

  return { status: "ready" };
}

export class PrepDraftWorkflow extends WorkflowEntrypoint<PrepDraftEnv, PrepDraftParams, PrepDraftResult> {
  public override run(event: Readonly<WorkflowEvent<PrepDraftParams>>, step: WorkflowStep): Promise<PrepDraftResult> {
    return runPrepDraftWorkflow(this.env, event, step);
  }
}
