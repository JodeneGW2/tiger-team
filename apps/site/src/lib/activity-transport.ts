import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ACTIVITY_EVENTS_PATH, activityAttempt, activityLogout, activitySession } from "@tiger/core/activity-contract";
import { eventBootstrapSchema } from "./events.ts";
import type { EventBootstrap, EventTransport } from "./event-transport.ts";

export const activityConfigSchema = Schema.Struct({
  applicationId: Schema.String.check(Schema.isPattern(/^\d+$/u)),
  guildId: Schema.String.check(Schema.isPattern(/^\d+$/u)),
  siteOrigin: Schema.Literal("https://tigerteam.gg"),
  mode: Schema.Literals(["disabled", "configured", "ready"]),
});

export interface ActivitySdk {
  ready(): Promise<void>;
  authorize(): Promise<{ code: string }>;
  authenticate(accessToken: string): Promise<{ user: { id: string } }>;
  watchUser(listener: (memberId: string) => void): Promise<void>;
  openWebsite(url: string): Promise<void>;
  dispose(): void;
}

const exchangeSchema = Schema.Struct({ ...activitySession.replyFields, bootstrap: eventBootstrapSchema });

class Refusal extends Error {}

export function createActivityTransport(
  config: typeof activityConfigSchema.Type,
  createSdk: () => ActivitySdk,
  fetcher: typeof fetch = fetch,
  timeoutMs = 15_000,
  base = "/",
  consentTimeoutMs = 180_000,
): EventTransport {
  let sdk: ActivitySdk | null = null;
  let session: { token: string; csrfToken: string; expiresAt: number } | null = null;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let disconnect = (): void => {};

  function clear(): void {
    generation++;
    session = null;
    clearTimeout(expiry);
    sdk?.dispose();
    sdk = null;
  }

  function invalidate(): void {
    const current = session;

    clear();

    if (current !== null) void revoke(current.token, current.csrfToken);
    disconnect();
  }

  async function revoke(token: string, csrfToken: string): Promise<void> {
    await fetcher(`${base}${activityLogout.path}`, {
      method: "POST", credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${token}`, "X-CSRF-Token": csrfToken },
    }).catch(() => undefined);
  }

  async function bounded<Result>(promise: Promise<Result>, active: number, limitMs = timeoutMs): Promise<Result> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const result = await Promise.race([promise, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Discord did not respond. Connect again or use the website.")), limitMs);
      })]);

      if (active !== generation) throw new Error("The Discord connection ended. Connect again.");

      return result;
    } finally { clearTimeout(timer); }
  }

  async function post<Result>(path: string, body: string, schema: Schema.Decoder<Result>, active: number): Promise<Result> {
    const response = await bounded(fetcher(`${base}${path}`, {
      method: "POST", credentials: "omit", cache: "no-store", redirect: "error",
      headers: { "Content-Type": "application/json", Accept: "application/json" }, body,
      signal: AbortSignal.timeout(timeoutMs),
    }), active);

    if (!response.ok) throw response.status === 403 ? new Refusal("Current Tiger Team membership is required.") : new Error("Discord sign-in failed. Connect again or use the website.");
    const parsed = Schema.decodeUnknownOption(schema)(await bounded(response.json(), active));

    if (Option.isNone(parsed)) throw new Error("The Discord sign-in response could not be read.");

    return parsed.value;
  }

  return {
    surface: "activity",
    async connect(): Promise<EventBootstrap> {
      clear();
      const active = generation;
      let issued: { token: string; csrfToken: string } | null = null;

      try {
        if (config.mode === "disabled") throw new Refusal("The Discord view is not available yet. Use the website to organize a run.");
        sdk = createSdk();
        const currentSdk = sdk;

        const authorizationReady = bounded(currentSdk.ready(), active).then(() => bounded(currentSdk.authorize(), active, consentTimeoutMs));
        const [attempt, authorization] = await Promise.all([post(activityAttempt.path, "{}", activityAttempt.reply, active), authorizationReady]);
        const reply = await post(activitySession.path, JSON.stringify({ attempt: attempt.attempt, code: authorization.code } satisfies typeof activitySession.request.Type), exchangeSchema, active);
        issued = { token: reply.sessionToken, csrfToken: reply.bootstrap.session.csrfToken };

        if (reply.bootstrap.google !== null) throw new Error("The Discord event response could not be read.");
        const serverExpiresAt = Date.parse(reply.expiresAt);

        if (!Number.isFinite(serverExpiresAt) || serverExpiresAt <= Date.now() || serverExpiresAt > Date.now() + 35 * 60_000) throw new Error("Your Discord session expired. Connect again.");
        const expiresAt = Math.min(serverExpiresAt, Date.now() + 30 * 60_000);
        let discordAccessToken = reply.discordAccessToken;

        Object.assign(reply, { discordAccessToken: "" });
        const authentication = currentSdk.authenticate(discordAccessToken);

        discordAccessToken = "";
        const authenticated = await bounded(authentication, active);

        if (authenticated.user.id !== reply.bootstrap.session.memberId) throw new Error("The Discord account changed. Connect again.");
        const checkedMemberId = reply.bootstrap.session.memberId;

        await bounded(currentSdk.watchUser(memberId => {
          if (active === generation && memberId !== checkedMemberId) invalidate();
        }), active);
        session = { token: reply.sessionToken, csrfToken: reply.bootstrap.session.csrfToken, expiresAt };
        Object.assign(reply, { sessionToken: "" });
        expiry = setTimeout(invalidate, Math.max(0, expiresAt - Date.now()));

        issued = null;

        return reply.bootstrap;
      } catch (error) {
        if (issued !== null) void revoke(issued.token, issued.csrfToken);

        if (active === generation) clear();

        if (error instanceof Refusal) throw error;
        throw new Error("Discord could not connect. Connect again or use the website.");
      }
    },
    async request(path, init) {
      const current = session;
      const active = generation;

      if (current === null || current.expiresAt <= Date.now()) {
        invalidate();
        throw new Error("Your Discord session expired. Connect again.");
      }

      const headers = new Headers(init.headers);

      headers.set("Authorization", `Bearer ${current.token}`);
      const response = await fetcher(`${base}${ACTIVITY_EVENTS_PATH}${path}`, { ...init, credentials: "omit", headers });

      if (active !== generation) throw new DOMException("The Discord connection ended.", "AbortError");

      return response;
    },
    async logout(csrfToken) {
      const current = session;

      clear();

      if (current === null) return;
      await revoke(current.token, csrfToken);
    },
    clear,
    onDisconnect(listener) { disconnect = listener; },
    async openWebsite() {
      try {
        if (sdk === null) {
          sdk = createSdk();
          await bounded(sdk.ready(), generation);
        }

        await bounded(sdk.openWebsite(`${config.siteOrigin}/events`), generation);
      } catch {
        invalidate();
        throw new Error("Discord could not open the website. Open tigerteam.gg/events in your browser.");
      }
    },
  };
}
