import {
  applicationCopy,
  APPLICATION_AI_DAILY_LIMITS,
  characterCount,
  choiceAnswer,
  FALLBACK_FOLLOWUP,
  firstIncomplete,
  generateFollowup,
  impliedRole,
  isUnderAge,
  LOOT_POLICY_VERSION,
  normalizeAnswer,
  POSTING_VERSION,
  questionNumber,
  questions,
  skipsQuestion,
  validateAnswer,
  wordCount,
  type ApplicationAi,
  type ModelConfig,
} from "@tiger/core/application";
import { contentSecurityPolicy } from "@tiger/ui";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { cookieRequiredPage, questionPage, receiptPage, reviewPage, statusCanChange } from "./application-pages.ts";
import {
  applicationCookie,
  applicationDigest,
  applicationSignatures,
  applicationToken,
  isApplicationToken,
  readApplicationForm,
  setApplicationCookie,
  type ApplicationCookieName,
} from "./application-security.ts";
import { recordFunnel, type FunnelDataset, type FunnelStep } from "./apply-funnel.ts";
import { failureCode } from "./background-failures.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import {
  beginOAuth,
  consumeOAuth,
  consumeReceipt,
  createDraft,
  deleteDraft,
  getApplication,
  getDraft,
  saveDraft,
  submitApplication,
} from "./domain/application.ts";
import type { ApplicationDraft, ApplicationRecord } from "./stores/application-store.ts";
import type { PublicCache } from "./request-context.ts";
import { ApplicationStore } from "./stores/application-store.ts";
import { type D1Failed, tryD1 as tryAsync, deferWork, type WaitUntilContext } from "./stores/d1.ts";
import { JobsStore } from "./stores/jobs-store.ts";
import { modelUsagePort } from "./domain/ai-budget.ts";
import { ModelUsageStore } from "./stores/model-usage-store.ts";

export type ApplicationRequestServices = ApplicationStore | JobsStore | ModelUsageStore;

export interface ApplicationEnv {
  readonly FORM_SECRET: string;
  readonly DISCORD_APPLICATION_ID: string;
  readonly DISCORD_CLIENT_SECRET: string;
  readonly DISCORD_GUILD_ID: string;
  readonly DISCORD_INVITE_URL?: string;
  readonly PUBLIC_SITE_ORIGIN: string;
  readonly JOBS: { send(body: { readonly id: string }): Promise<void> };
  readonly AI?: ApplicationAi;
  readonly AI_GATEWAY_NAME: string;
  readonly AI_APPLICATION_MODEL?: string;
  readonly FUNNEL?: FunnelDataset;
}

const RECEIPT_REFRESH_SECONDS = 20;

const DRAFT_COOKIE_SECONDS = 5_400;

const OAUTH_DRAFT_COOKIE_SECONDS = 86_400;

const STATUS_COOKIE_SECONDS = 30 * 24 * 60 * 60;

const isStatusId = (value: string): boolean => /^[1-9]\d{0,9}$/u.test(value);

function parseSignedPair(
  raw: string | null,
  isValidValue: (value: string) => boolean,
): { readonly value: string; readonly signature: string } | null {
  const [value, signature, ...rest] = (raw ?? "").split(".");

  return rest.length === 0 && value && signature && isValidValue(value) ? { value, signature } : null;
}

const sentPair = (request: Request) => parseSignedPair(applicationCookie(request, "sent"), isApplicationToken);

const statusPair = (request: Request, url: URL) =>
  parseSignedPair(url.searchParams.get("t") ?? applicationCookie(request, "tt_status"), isStatusId);

function withCookies(result: Response, ...cookies: readonly string[]): Response {
  for (const cookie of cookies) result.headers.append("Set-Cookie", cookie);

  return result;
}

const draftCookie = (token: string, maxAge = DRAFT_COOKIE_SECONDS): string => setApplicationCookie("tt_draft", token, maxAge);

const clearCookie = (name: ApplicationCookieName): string => setApplicationCookie(name, "", 0);

function recoverApplicationStep<A, E, R>(
  operation: string,
  program: Effect.Effect<A, E, R>,
): Effect.Effect<void, never, R> {
  return program.pipe(
    Effect.asVoid,
    Effect.catch(error => Effect.sync(() => {
      console.warn(JSON.stringify({
        event: "application_recovery",
        operation,
        code: failureCode(error),
      }));
    })),
  );
}

function statusApplication(
  request: Request,
  url: URL,
  signatures: ReturnType<typeof applicationSignatures>,
  actor: { readonly member_id: string },
): Effect.Effect<ApplicationRecord | null, D1Failed, ApplicationStore> {
  const parsed = statusPair(request, url);

  if (!parsed) return Effect.succeed(null);

  return Effect.gen(function* () {
    if (!(yield* tryAsync("application.verifyStatus", () => signatures.verify("status", parsed.value, parsed.signature)))) return null;

    return yield* getApplication(actor, { id: Number(parsed.value) });
  });
}

export function applicationModel(env: ApplicationEnv): ModelConfig<ModelUsageStore> | undefined {
  if (!env.AI || !env.AI_APPLICATION_MODEL) return undefined;

  return { ai: env.AI, gateway: env.AI_GATEWAY_NAME, textModel: env.AI_APPLICATION_MODEL, usage: modelUsagePort };
}

function response(body: string | null, status = 200, headers?: HeadersInit): Response {
  const init: ResponseInit = { status };

  if (headers !== undefined) init.headers = headers;

  const result = new Response(body, init);
  result.headers.set("Cache-Control", "no-store");
  result.headers.set("Content-Security-Policy", contentSecurityPolicy);
  result.headers.set("Referrer-Policy", "same-origin");
  result.headers.set("X-Content-Type-Options", "nosniff");
  result.headers.set("X-Frame-Options", "DENY");

  return result;
}

function htmlResponse(html: string, status = 200): Response {
  return response(html, status, { "Content-Type": "text/html; charset=utf-8" });
}

function retryResponse(status: number): Response {
  return response(applicationCopy["error.retry"], status);
}

function redirect(path: string, ...cookies: readonly string[]): Response {
  return withCookies(response(null, 303, { Location: path }), ...cookies);
}

const NOTICE_BY_PARAM = [
  ["expired", null, "recovery.expired"],
  ["saved", null, "review.saved"],
  ["recovered", null, "recovery.recovered"],
  ["recovery", "invalid", "recovery.invalid"],
  ["recovery", "retry", "recovery.conflict"],
  ["discord", "cancelled", "discord.cancelled"],
  ["discord", "failed", "discord.failed"],
  ["history", "changed", "followup.changed"],
  ["retry", null, "error.retry"],
] as const;

function noticeOf(params: URLSearchParams): string | undefined {
  for (const [key, expected, copy] of NOTICE_BY_PARAM) {
    if (expected === null ? params.has(key) : params.get(key) === expected) return applicationCopy[copy];
  }

  return undefined;
}

function screenPath(number: number): string {
  return number > questions.length ? "/apply/review" : `/apply/q/${number}`;
}

function requestedPosting(url: URL): string | null {
  const value = url.searchParams.get("role");

  return questions[0]?.choices.find((choice) => choice.value === value)?.value ?? null;
}

function firstQuestionPath(posting: string | null, expired: boolean): string {
  const query = new URLSearchParams();

  if (posting !== null) query.set("role", posting);

  if (expired) query.set("expired", "1");

  return query.size === 0 ? "/apply/q/1" : `/apply/q/1?${query}`;
}

const recoveryAnswerLimit = 3_200;

const recoveryKeyPattern = /^[a-f0-9]{64}$/;

const decodeRecoveryPayload = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String.check(Schema.isMaxCodePoints(recoveryAnswerLimit))).check(Schema.makeFilter((value) => Object.keys(value).length <= questions.length)));

function recoveryAnswers(form: URLSearchParams): { readonly ok: true; readonly answers: Record<string, string>; readonly key: string } | { readonly ok: false } {
  const key = form.get("recovery_key") ?? "";
  const payload = form.get("recovery_answers") ?? "";

  if (!recoveryKeyPattern.test(key) || payload.length === 0 || payload.length > 28_000) return { ok: false };

  let parsed: unknown;

  try {
    parsed = JSON.parse(payload);
  } catch {
    return { ok: false };
  }

  const validated = decodeRecoveryPayload(parsed);

  if (Option.isNone(validated)) return { ok: false };

  const answers: Record<string, string> = {};

  for (const [entryKey, value] of Object.entries(validated.value)) {
    const question = questions.find((item) => item.key === entryKey);

    if (!question) return { ok: false };
    answers[entryKey] = normalizeAnswer(value);
  }

  return { ok: true, answers, key };
}

function recoveredDraft(draft: ApplicationDraft, answers: Readonly<Record<string, string>>): ApplicationDraft | null {
  const nextAnswers = { ...draft.answers };

  for (const question of questions) {
    const value = answers[question.key];

    if (value === undefined) continue;

    if (value !== "" && validateAnswer(question, value) !== null) return null;
    nextAnswers[question.key] = value;
  }

  const historyChanged = answers.history !== undefined && answers.history !== draft.answers.history;
  const hasHistory = nextAnswers.history !== undefined && nextAnswers.history !== "";
  delete nextAnswers.followup;

  return {
    ...draft,
    answers: nextAnswers,
    history_rev: historyChanged ? draft.history_rev + 1 : Math.max(1, draft.history_rev),
    followup: hasHistory ? FALLBACK_FOLLOWUP : null,
    followup_source: hasHistory ? "fallback" : null,
  };
}

function incomplete(draft: ApplicationDraft): number {
  return firstIncomplete(draft.answers, draft.followup !== null);
}

async function withinRateLimit(cache: PublicCache, origin: string, key: string, limit: number): Promise<boolean> {
  const request = new Request(new URL(`/apply/_rate/${key}`, origin));
  const previous = await cache.match(request);
  const count = previous ? Number(await previous.text()) : 0;

  if (!Number.isSafeInteger(count) || count < 0 || count >= limit) {
    return false;
  }

  await cache.put(request, new Response(String(count + 1), { headers: { "Cache-Control": "max-age=3600" } }));

  return true;
}

const decodeDiscordIdentity = Schema.decodeUnknownOption(Schema.Struct({
  id: Snowflake,
  username: Schema.String.check(Schema.isMinLength(1), Schema.isMaxCodePoints(100)),
  global_name: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxCodePoints(100)))),
}));

const decodeDiscordAccess = Schema.decodeUnknownOption(Schema.Struct({ access_token: Schema.String.check(Schema.isMinLength(1)), token_type: Schema.Literal("Bearer") }));

const discordOAuthCode = Schema.Union([
  Schema.Literals([
    "invalid_client",
    "invalid_grant",
    "invalid_request",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
    "access_denied",
    "server_error",
    "temporarily_unavailable",
  ]),
  Schema.Int.check(Schema.makeFilter(Number.isSafeInteger)),
]);

const decodeDiscordOAuthCode = Schema.decodeUnknownOption(discordOAuthCode);

const decodeDiscordErrorBody = Schema.decodeUnknownSync(Schema.Struct({
  error: Schema.optional(Schema.Unknown),
  code: Schema.optional(Schema.Unknown),
}));

const decodeTokenResponseBody = Schema.decodeUnknownOption(Schema.Struct({ token_type: Schema.optional(Schema.Unknown) }));

type OAuthDiagnosticStep = "state_check" | "code_exchange" | "users_me";

type OAuthDiagnosticOutcome = "success" | "failure";

type OAuthDiagnosticReason =
  | "missing_callback_draft"
  | "invalid_state_format"
  | "invalid_state_signature"
  | "missing_or_expired_state"
  | "validated_state"
  | "missing_or_invalid_code"
  | "token_http_failure"
  | "token_malformed_response"
  | "token_transport_failure"
  | "users_me_http_failure"
  | "users_me_malformed_response"
  | "users_me_transport_failure"
  | "success";

type OAuthDiagnosticCode = typeof discordOAuthCode.Type | null;

type TokenTypeMetadata = "Bearer" | "bearer" | "other" | "missing";

async function responseErrorCode(response: Response): Promise<OAuthDiagnosticCode> {
  try {
    const body = decodeDiscordErrorBody(await response.json());
    const oauthError = decodeDiscordOAuthCode(body.error);

    if (Option.isSome(oauthError)) return oauthError.value;

    return Option.getOrNull(decodeDiscordOAuthCode(body.code));
  } catch {
    return null;
  }
}

function oauthDiagnostic(
  step: OAuthDiagnosticStep,
  outcome: OAuthDiagnosticOutcome,
  reason: OAuthDiagnosticReason,
  status: number | null,
  discordErrorCode: OAuthDiagnosticCode,
  tokenType?: TokenTypeMetadata,
): void {
  console.info(JSON.stringify({
    event: "application_oauth",
    step,
    outcome,
    reason,
    status,
    discord_error_code: discordErrorCode,
    token_type: tokenType,
  }));
}

async function identifyDiscord(code: string, env: ApplicationEnv, transport: typeof fetch): Promise<{ id: string; username: string } | null> {
  let tokenResponse: Response;

  try {
    tokenResponse = await transport("https://discord.com/api/v10/oauth2/token", {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_APPLICATION_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: new URL("/apply/callback", env.PUBLIC_SITE_ORIGIN).href,
      }),
      signal: AbortSignal.timeout(6_000),
    });
  } catch {
    oauthDiagnostic("code_exchange", "failure", "token_transport_failure", null, null);

    return null;
  }

  if (!tokenResponse.ok) {
    oauthDiagnostic("code_exchange", "failure", "token_http_failure", tokenResponse.status, await responseErrorCode(tokenResponse));

    return null;
  }

  let tokenPayload: unknown;

  try {
    tokenPayload = await tokenResponse.json();
  } catch {
    oauthDiagnostic("code_exchange", "failure", "token_malformed_response", tokenResponse.status, null, "missing");

    return null;
  }

  const token = decodeDiscordAccess(tokenPayload);

  if (Option.isNone(token)) {
    const metadata = decodeTokenResponseBody(tokenPayload);
    const tokenType = Option.isSome(metadata) ? metadata.value.token_type : undefined;
    let tokenTypeMetadata: TokenTypeMetadata = "other";

    if (tokenType === undefined) tokenTypeMetadata = "missing";
    else if (tokenType === "Bearer" || tokenType === "bearer") tokenTypeMetadata = tokenType;

    oauthDiagnostic("code_exchange", "failure", "token_malformed_response", tokenResponse.status, null, tokenTypeMetadata);

    return null;
  }

  oauthDiagnostic("code_exchange", "success", "success", tokenResponse.status, null);

  let identityResponse: Response;

  try {
    identityResponse = await transport("https://discord.com/api/v10/users/@me", {
      redirect: "manual",
      headers: { Authorization: `Bearer ${token.value.access_token}` },
      signal: AbortSignal.timeout(6_000),
    });
  } catch {
    oauthDiagnostic("users_me", "failure", "users_me_transport_failure", null, null);

    return null;
  }

  if (!identityResponse.ok) {
    oauthDiagnostic("users_me", "failure", "users_me_http_failure", identityResponse.status, await responseErrorCode(identityResponse));

    return null;
  }

  let identityPayload: unknown;

  try {
    identityPayload = await identityResponse.json();
  } catch {
    oauthDiagnostic("users_me", "failure", "users_me_malformed_response", identityResponse.status, null);

    return null;
  }

  const identity = decodeDiscordIdentity(identityPayload);

  if (Option.isNone(identity)) {
    oauthDiagnostic("users_me", "failure", "users_me_malformed_response", identityResponse.status, null);

    return null;
  }

  oauthDiagnostic("users_me", "success", "success", identityResponse.status, null);

  return { id: identity.value.id, username: identity.value.global_name ?? identity.value.username };
}

type JoinCheck = (application: ApplicationRecord) => Effect.Effect<void, D1Failed, JobsStore>;

function handleApplicationRequest(
  request: Request,
  env: ApplicationEnv,
  context: WaitUntilContext,
  cache: PublicCache,
  transport: typeof fetch = fetch,
  clock: () => Date = () => new Date(),
  joinCheck?: JoinCheck,
): Effect.Effect<Response, never, ApplicationRequestServices> {
  const url = new URL(request.url);
  const questionMatch = /^\/apply\/q\/([1-9]\d?)$/.exec(url.pathname);
  const number = questionMatch ? Number(questionMatch[1]) : 0;
  const question = questions[number - 1];
  const isQuestion = questionMatch !== null && question !== undefined;
  const isReview = url.pathname === "/apply/review";
  const isRecovery = url.pathname === "/apply/recover";
  const isCallback = url.pathname === "/apply/callback";
  const isSent = url.pathname === "/apply/sent";
  const isStatus = url.pathname === "/apply/status";
  const isEntry = url.pathname === "/apply";
  const isHealth = url.pathname === "/apply/health";

  if (!isQuestion && !isReview && !isRecovery && !isCallback && !isSent && !isStatus && !isEntry && !isHealth) {
    return Effect.succeed(response("Not found", 404));
  }

  const allow = isQuestion || isReview || isRecovery ? "GET, POST" : "GET";

  if (request.method !== "GET" && !(request.method === "POST" && (isQuestion || isReview || isRecovery))) {
    return Effect.succeed(response("Method not allowed", 405, { Allow: allow }));
  }

  if (isHealth) {
    return Effect.succeed(response(null, 204));
  }

  const rawDraftCookie = isSent || isStatus ? null : applicationCookie(request, "tt_draft");
  const draftToken = rawDraftCookie && isApplicationToken(rawDraftCookie) ? rawDraftCookie : null;

  if (isSent || isStatus) {
    if (!(isSent && sentPair(request) !== null) && statusPair(request, url) === null) {
      return Effect.succeed(redirect("/", clearCookie("sent")));
    }
  } else {
    if (!draftToken && (isRecovery || request.method === "POST")) {
      return Effect.succeed(redirect("/apply?expired=1"));
    }

    if (!draftToken && isQuestion && number === 1) {
      return Effect.succeed(htmlResponse(cookieRequiredPage(), 400));
    }
  }

  return Effect.gen(function* () {
    const signatures = applicationSignatures(env.FORM_SECRET);

    const funnel = (step: FunnelStep, token: string, entry?: { readonly key: string; readonly number: number }) =>
      tryAsync("application.funnel", async () =>
        recordFunnel(env.FUNNEL, step, await signatures.sign("funnel", token), entry),
      );

    const now = () => clock().toISOString();
    const botActor = { member_id: env.DISCORD_APPLICATION_ID };

    if (isSent || isStatus) {
      const sent = isSent ? sentPair(request) : null;

      const validSent = sent !== null
        && (yield* tryAsync("application.verifyReceipt", () => signatures.verify("receipt", sent.value, sent.signature)));

      const receipt = validSent && sent ? yield* consumeReceipt(botActor, { token: sent.value, now: now() }) : null;
      const application = receipt ?? (yield* statusApplication(request, url, signatures, botActor));

      if (application === null) {
        return redirect("/", clearCookie("sent"));
      }

      const id = String(application.id);
      const statusToken = `${id}.${yield* tryAsync("application.signStatus", () => signatures.sign("status", id))}`;
      const statusUrl = `${env.PUBLIC_SITE_ORIGIN}/apply/status?t=${statusToken}`;
      const page = receiptPage(application, env.DISCORD_GUILD_ID, env.DISCORD_INVITE_URL, receipt !== null && url.searchParams.get("dup") === "1", statusUrl, receipt === null);
      const result = htmlResponse(page);

      if (statusCanChange(application)) result.headers.set("Refresh", String(RECEIPT_REFRESH_SECONDS));

      if (joinCheck !== undefined && application.status === "awaiting_join" && application.thread_id === null) {
        yield* deferWork(context, recoverApplicationStep("receipt_join_check", joinCheck(application)));
      }

      return withCookies(result, clearCookie("sent"), setApplicationCookie("tt_status", statusToken, STATUS_COOKIE_SECONDS));
    }

    const actor = { member_id: draftToken ?? "application" };
    let draft = draftToken ? yield* getDraft(actor, { token: draftToken, now: now() }) : null;

    const verifyDraftForm = (token: string, operation: string, isRevision: (value: string) => boolean, byteLimit?: number) =>
      Effect.gen(function* () {
        if (request.headers.get("Origin") !== new URL(env.PUBLIC_SITE_ORIGIN).origin) return retryResponse(403);
        const parsed = yield* tryAsync(operation, () => readApplicationForm(request, byteLimit));

        if (!parsed.ok) return retryResponse(parsed.status);
        const submittedRevision = parsed.form.get("_revision");

        if (!submittedRevision || !isRevision(submittedRevision)
          || !(yield* tryAsync("application.verifyCsrf", () => signatures.verify("csrf", `${token}:${submittedRevision}`, parsed.form.get("_csrf") ?? "")))) {
          return retryResponse(403);
        }

        return { form: parsed.form, submittedRevision };
      });

    if (isRecovery) {
      if (request.method !== "POST" || !draft) {
        return redirect("/apply?expired=1");
      }

      if (Object.keys(draft.answers).length !== 0 || draft.followup !== null || draft.history_rev !== 0) {
        return redirect(`${screenPath(Math.min(incomplete(draft), questions.length))}?recovery=retry`);
      }

      const expectedRevision = String(draft.revision);
      const verified = yield* verifyDraftForm(draft.token, "application.readRecoveryForm", value => value === expectedRevision, 192_000);

      if (verified instanceof Response) return verified;
      const recovery = recoveryAnswers(verified.form);

      if (!recovery.ok) return redirect(`${screenPath(incomplete(draft))}?recovery=invalid`);
      const next = recoveredDraft(draft, recovery.answers);

      if (!next) return redirect(`${screenPath(incomplete(draft))}?recovery=invalid`);
      const saved = yield* saveDraft(actor, { draft: next, expectedRevision: draft.revision, now: now() });

      if (!saved) return redirect("/apply/q/1?recovery=retry");

      return redirect(`${screenPath(incomplete(saved))}?recovered=1`, draftCookie(saved.token));
    }

    if (!draft) {
      if (request.method === "POST" || isCallback) {
        if (isCallback) oauthDiagnostic("state_check", "failure", "missing_callback_draft", null, null);

        return redirect("/apply?expired=1");
      }

      const hour = Math.floor(clock().getTime() / 3_600_000);
      const ipKey = yield* tryAsync("application.signRate", () => signatures.sign("rate", request.headers.get("CF-Connecting-IP") ?? "local"));

      if (!(yield* tryAsync("application.withinRateLimit", () => withinRateLimit(cache, env.PUBLIC_SITE_ORIGIN, `new/${ipKey}/${hour}`, 10)))) {
        return retryResponse(429);
      }

      if (draftToken) yield* deleteDraft(actor, { token: draftToken });

      const newToken = applicationToken();
      draft = yield* createDraft({ member_id: newToken }, { token: newToken, now: now(), postingVersion: POSTING_VERSION });
      yield* funnel("start", newToken);

      return redirect(firstQuestionPath(requestedPosting(url), Boolean(rawDraftCookie) || url.searchParams.has("expired")), draftCookie(draft.token));
    }

    if (isEntry) {
      const first = incomplete(draft);

      return redirect(first === 1 ? firstQuestionPath(requestedPosting(url), false) : screenPath(first));
    }

    if (isCallback) {
      const state = url.searchParams.get("state") ?? "";
      const [stateToken, signature] = state.split(".");

      const stateFormatValid = state.length === 97 && stateToken !== undefined && stateToken.length > 0
        && signature !== undefined && signature.length > 0 && isApplicationToken(stateToken)
        && url.searchParams.getAll("state").length === 1;

      const callbackDraftToken = draft.token;
      const callbackDraftRevision = draft.revision;

      const stateSignatureValid = stateFormatValid && stateToken !== undefined && signature !== undefined
        ? yield* tryAsync("application.verifyOAuth", () => signatures.verify("oauth", `${callbackDraftToken}:${callbackDraftRevision}:${stateToken}`, signature))
        : false;

      if (!stateFormatValid || !stateSignatureValid || stateToken === undefined) {
        oauthDiagnostic("state_check", "failure", stateFormatValid ? "invalid_state_signature" : "invalid_state_format", null, null);

        return redirect("/apply/review?discord=failed");
      }

      const stateHash = yield* tryAsync("application.digestState", () => applicationDigest(stateToken));
      const stateRecord = yield* consumeOAuth(actor, { stateHash, token: draft.token, now: now() });

      if (!stateRecord) {
        oauthDiagnostic("state_check", "failure", "missing_or_expired_state", null, null);

        return redirect("/apply/review?discord=failed");
      }

      oauthDiagnostic("state_check", "success", "validated_state", null, null);

      if (url.searchParams.get("error") === "access_denied") {
        return redirect("/apply/review?discord=cancelled");
      }

      if (incomplete(draft) <= questions.length) {
        return redirect(screenPath(incomplete(draft)));
      }

      const code = url.searchParams.get("code");
      const codeValid = code !== null && code.length > 0 && code.length <= 2_048 && url.searchParams.getAll("code").length === 1;

      if (!codeValid) {
        oauthDiagnostic("code_exchange", "failure", "missing_or_invalid_code", null, null);

        return redirect("/apply/review?discord=failed");
      }

      const identity = yield* tryAsync("application.identifyDiscord", () => identifyDiscord(code, env, transport));

      if (!identity) {
        return redirect("/apply/review?discord=failed");
      }

      const receiptToken = applicationToken();

      const saved = yield* submitApplication(actor, {
        token: draft.token,
        revision: stateRecord.revision,
        discordUserId: identity.id,
        discordUsername: identity.username,
        receiptToken,
        now: now(),
      });

      if (!saved) {
        const current = yield* getDraft(actor, { token: draft.token, now: now() });

        return redirect(current ? "/apply/review?discord=failed" : "/apply?expired=1");
      }

      if (!saved.duplicate) yield* funnel("sent", draft.token);

      if (!saved.jobId && !saved.duplicate) {
        console.error(JSON.stringify({
          event: "application_submit",
          step: "job_missing",
          outcome: "failure",
          reason: "no_outbox_row",
          application_id: saved.application.id,
        }));
      }

      if (saved.jobId) {
        const jobId = saved.jobId;

        yield* deferWork(context, recoverApplicationStep("submit_enqueue_job", Effect.gen(function* () {
          yield* tryAsync("application.jobs.send", () => env.JOBS.send({ id: jobId }));
          yield* Effect.flatMap(JobsStore, store => store.markEnqueued(botActor, { id: jobId, now: now() }));
        })));
      }

      const receiptSig = yield* tryAsync("application.signReceipt", () => signatures.sign("receipt", receiptToken));

      return redirect(
        `/apply/sent${saved.duplicate ? "?dup=1" : ""}`,
        clearCookie("tt_draft"),
        setApplicationCookie("sent", `${receiptToken}.${receiptSig}`, 600),
      );
    }

    const first = incomplete(draft);

    if ((isReview && first <= questions.length) || (isQuestion && number > first)) {
      return redirect(screenPath(first));
    }

    if (isQuestion && number === questionNumber("followup") && !draft.followup) {
      return redirect(screenPath(questionNumber("history")));
    }

    let error: string | undefined;
    let answer: string | undefined;
    let status = 200;

    if (request.method === "GET" && number === 1 && draft.answers.position === undefined) answer = requestedPosting(url) ?? undefined;

    if (request.method === "POST") {
      const postDraftToken = draft.token;
      const verified = yield* verifyDraftForm(postDraftToken, "application.readForm", value => /^(0|[1-9]\d{0,15})$/.test(value));

      if (verified instanceof Response) return verified;
      const { form, submittedRevision } = verified;

      if (submittedRevision !== String(draft.revision)) {
        return redirect(`${isReview ? "/apply/review" : screenPath(number)}?retry=1`);
      }

      const hour = Math.floor(clock().getTime() / 3_600_000);
      const rateKey = yield* tryAsync("application.signRate", () => signatures.sign("rate", postDraftToken));

      if (!(yield* tryAsync("application.withinRateLimit", () => withinRateLimit(cache, env.PUBLIC_SITE_ORIGIN, `post/${rateKey}/${hour}`, 60)))) {
        answer = question ? choiceAnswer(question, form.get("answer") ?? "", form.get("answer_other") ?? "") : undefined;
        error = applicationCopy["error.retry"];
        status = 429;
      } else {
        const action = form.get("action") ?? (url.searchParams.get("back") === "1" ? "back" : url.searchParams.get("save") === "1" ? "save" : "continue");

        if (isReview) {
          if (action !== "save" && action !== "continue" && action !== "back") {
            return retryResponse(400);
          }

          if (action === "continue" && form.get("confirm") !== "yes") {
            error = applicationCopy["error.confirm"];
            status = 422;
          } else if (action === "continue" && form.get("loot_policy") !== "yes") {
            error = applicationCopy["error.lootAgreement"];
            status = 422;
          } else if (action === "continue" && form.get("addon") !== "yes") {
            error = applicationCopy["error.addonAgreement"];
            status = 422;
          } else if (action === "continue" && form.get("consent") !== "yes") {
            error = applicationCopy["error.consent"];
            status = 422;
          } else {
            const saved = yield* saveDraft(actor, { draft, expectedRevision: draft.revision, now: now() });

            if (!saved) {
              return redirect("/apply/review?retry=1");
            }

            draft = saved;

            if (action === "save" || action === "back") {
              return redirect(action === "back" ? screenPath(questions.length) : "/apply/review", draftCookie(draft.token));
            }

            const stateToken = applicationToken();
            const stateHash = yield* tryAsync("application.digestState", () => applicationDigest(stateToken));

            const created = yield* beginOAuth(actor, {
              stateHash,
              token: draft.token,
              revision: draft.revision,
              consent: true,
              lootPolicyAgreement: true,
              lootPolicyVersion: LOOT_POLICY_VERSION,
              addonAgreement: true,
              now: now(),
            });

            if (!created) {
              return redirect("/apply/review?retry=1");
            }

            const authorization = new URL("https://discord.com/oauth2/authorize");
            const reviewDraftToken = draft.token;
            const reviewDraftRevision = draft.revision;
            const oauthSig = yield* tryAsync("application.signOAuth", () => signatures.sign("oauth", `${reviewDraftToken}:${reviewDraftRevision}:${stateToken}`));

            authorization.search = new URLSearchParams({
              client_id: env.DISCORD_APPLICATION_ID,
              redirect_uri: new URL("/apply/callback", env.PUBLIC_SITE_ORIGIN).href,
              response_type: "code",
              scope: "identify",
              state: `${stateToken}.${oauthSig}`,
            }).toString();

            yield* funnel("discord", draft.token);

            return redirect(authorization.href, draftCookie(draft.token, OAUTH_DRAFT_COOKIE_SECONDS));
          }
        } else if (question) {
          if (action !== "continue" && action !== "back" && action !== "reserve" && action !== "save") {
            return retryResponse(400);
          }

          answer = choiceAnswer(question, form.get("answer") ?? "", form.get("answer_other") ?? "");

          if (question.key === "age" && isUnderAge(answer)) {
            yield* funnel("stop_age", draft.token, question);
            yield* deleteDraft(actor, { token: draft.token });

            return withCookies(htmlResponse(questionPage(draft, question, "", { stopAge: true, answer })), clearCookie("tt_draft"));
          }

          if (action === "reserve" && question.key !== "schedule") {
            return retryResponse(400);
          }

          const validation = validateAnswer(question, answer);
          const freeText = question.kind === "text" || question.kind === "line" || question.kind === "name";
          const tooLong = freeText && (wordCount(answer) > question.maxWords || characterCount(answer) > question.maxChars);

          if (tooLong || (action === "back" && freeText && characterCount(answer) > question.maxChars)) {
            error = applicationCopy["error.long"].replace("{max}", String(question.maxWords)).replace("{characters}", String(question.maxChars));
            status = 422;
          } else if (validation && (action !== "back" && action !== "save" || (!freeText && answer !== ""))) {
            error = validation;
            status = 422;
          } else {
            const next = { ...draft, answers: { ...draft.answers, [question.key]: answer } };
            const changedHistory = question.key === "history" && answer !== draft.answers.history;

            if (changedHistory) {
              next.history_rev += 1;
              next.followup = null;
              next.followup_source = null;
              delete next.answers.followup;
            }

            const needsFollowup = question.key === "history" && action === "continue" && !next.followup;

            const editedHistory = (changedHistory && draft.answers.history !== undefined)
              || (needsFollowup && draft.history_rev > 1);

            if (needsFollowup) {
              next.followup = FALLBACK_FOLLOWUP;
              next.followup_source = "fallback";
            }

            if (action === "reserve") next.answers.position = "reserve";
            const postingRole = impliedRole(next.answers.position);

            if (question.key === "position" && postingRole !== undefined) next.answers.role = postingRole;

            const saved = yield* saveDraft(actor, { draft: next, expectedRevision: draft.revision, now: now() });

            if (!saved) return redirect(`${screenPath(number)}?retry=1`);
            draft = saved;

            if (needsFollowup) {
              const model = applicationModel(env);
              const historyAnswer = answer;

              if (model) {
                yield* recoverApplicationStep("generate_followup", Effect.gen(function* () {
                  const allowed = yield* Effect.flatMap(JobsStore, store => store.reserveDailyAiCall(botActor, {
                    kind: "application_followup",
                    now: now(),
                    limit: APPLICATION_AI_DAILY_LIMITS.followup,
                  }));

                  if (allowed) {
                    const followup = yield* generateFollowup(historyAnswer, model);

                    if (followup.source === "generated") {
                      const updated = yield* saveDraft(actor, {
                        draft: { ...saved, followup: followup.question, followup_source: followup.source },
                        expectedRevision: saved.revision,
                        now: now(),
                      });

                      if (updated) draft = updated;
                    }
                  }
                }));
              }
            }

            if (question.key === "schedule" && answer !== "both" && draft.answers.position !== "reserve" && action !== "back" && action !== "save") {
              error = applicationCopy["stop.schedule"];
              status = 422;
              yield* funnel("stop_schedule", draft.token, question);
            } else {
              if (action === "continue") yield* funnel("answer", draft.token, question);

              const answered = draft.answers;

              const skipped = (target: number): boolean => {
                const screen = questions[target - 1];

                return screen !== undefined && skipsQuestion(screen, answered);
              };

              const step = (from: number, by: 1 | -1): number => {
                let target = from;

                while (skipped(target)) target += by;

                return target;
              };

              const current = draft;

              const destination = Match.value(action).pipe(
                Match.when("back", () => Math.max(1, step(number - 1, -1))),
                Match.whenOr("reserve", "save", () => number),
                Match.orElse(() => Math.min(step(number + 1, 1), incomplete(current))),
              );

              const suffix = action === "save" ? "?saved=1" : editedHistory && action === "continue" ? "?history=changed" : "";

              return redirect(`${screenPath(destination)}${suffix}`, draftCookie(draft.token));
            }
          }
        }
      }
    }

    const renderDraftToken = draft.token;
    const renderDraftRevision = draft.revision;
    const csrf = yield* tryAsync("application.signCsrf", () => signatures.sign("csrf", `${renderDraftToken}:${renderDraftRevision}`));
    const recoveryKey = yield* tryAsync("application.digestRecovery", () => applicationDigest(`recovery:${renderDraftToken}`));
    const notice = noticeOf(url.searchParams);
    const remainingMs = Math.max(0, Date.parse(draft.expires_at) - clock().getTime());

    const html = isReview
      ? reviewPage(draft, csrf, remainingMs, error, notice, recoveryKey)
      : question ? questionPage(draft, question, csrf, {
          error,
          notice,
          answer,
          recoveryKey,
          recoveryEnabled: url.searchParams.has("expired") || url.searchParams.get("recovery") === "invalid" || url.searchParams.get("recovery") === "retry",
          remainingMs,
        }) : "Not found";

    const result = htmlResponse(html, status);

    return request.method === "POST" ? withCookies(result, draftCookie(draft.token, Math.floor(remainingMs / 1_000))) : result;
  }).pipe(
    Effect.catch(() => Effect.succeed(retryResponse(503))),
    Effect.catchDefect(() => Effect.succeed(retryResponse(503))),
  );
}

export async function prepareApplicationRequest(
  request: Request,
  env: ApplicationEnv,
  context: WaitUntilContext,
  cache: PublicCache,
  transport: typeof fetch = fetch,
  clock: () => Date = () => new Date(),
  joinCheck?: JoinCheck,
): Promise<Effect.Effect<Response, never, ApplicationRequestServices>> {
  const url = new URL(request.url);
  const isSent = url.pathname === "/apply/sent";
  const isStatus = url.pathname === "/apply/status";

  if (request.method === "GET" && (isSent || isStatus)) {
    try {
      const signatures = applicationSignatures(env.FORM_SECRET);
      const sent = isSent ? sentPair(request) : null;
      const validSent = sent !== null && await signatures.verify("receipt", sent.value, sent.signature);
      const status = statusPair(request, url);
      const validStatus = status !== null && await signatures.verify("status", status.value, status.signature);

      if (!validSent && !validStatus) {
        return Effect.succeed(redirect("/", clearCookie("sent")));
      }
    } catch {
      return handleApplicationRequest(request, env, context, cache, transport, clock, joinCheck);
    }
  }

  return handleApplicationRequest(request, env, context, cache, transport, clock, joinCheck);
}
