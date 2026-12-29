import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { RELAY_STATUS, relayMessageSchema, type relayClaimSchema, type relayEventSchema, type relayLeaseSchema, type relayReleaseSchema } from "@tiger/core/relay-ingress";

export const LEASE_RENEW_MS = 30_000;

export const ACK_FRESH_MS = 60_000;

const decodeClaimed = Schema.decodeUnknownSync(Schema.Struct({ generation: positiveInt }));

const decodeSpooledMessage = Schema.decodeUnknownSync(Schema.fromJsonString(relayMessageSchema));

export interface IngressDeps {
  readonly post: (body: string) => Promise<Response>;
  readonly now: () => number;
  readonly lastAck: () => number;
}

async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export class IngressLease {
  private readonly deps: IngressDeps;
  private generation: number | null = null;
  private fenced = false;
  private ingressOk = true;

  public constructor(deps: IngressDeps) {
    this.deps = deps;
  }

  public async send(spooled: string): Promise<"sent" | "legacy"> {
    try {
      const message = decodeSpooledMessage(spooled);
      const response = await this.deps.post(JSON.stringify({ type: "event", message } satisfies typeof relayEventSchema.Type));
      await discardBody(response);

      this.ingressOk = response.ok;

      return response.ok ? "sent" : "legacy";
    } catch {
      this.ingressOk = false;

      return "legacy";
    }
  }

  public async renew(): Promise<"renewed" | "skipped" | "fenced" | "disabled" | "failed"> {
    if (this.fenced) return "fenced";

    try {
      if (this.generation === null) {
        const response = await this.deps.post(JSON.stringify({ type: "claim" } satisfies typeof relayClaimSchema.Type));

        if (response.status === RELAY_STATUS.disabled) {
          await discardBody(response);

          return "disabled";
        }

        if (!response.ok) {
          await discardBody(response);

          return "failed";
        }

        this.generation = decodeClaimed(await response.json()).generation;
      }

      if (!this.ingressOk || this.deps.now() - this.deps.lastAck() > ACK_FRESH_MS) return "skipped";
      const response = await this.deps.post(JSON.stringify({ type: "lease", generation: this.generation } satisfies typeof relayLeaseSchema.Type));
      await discardBody(response);

      if (response.status === RELAY_STATUS.fenced) {
        this.fenced = true;

        return "fenced";
      }

      if (response.status === RELAY_STATUS.disabled) return "disabled";

      return response.ok ? "renewed" : "failed";
    } catch {
      return "failed";
    }
  }

  public async release(): Promise<void> {
    if (this.generation === null || this.fenced) return;
    const response = await this.deps.post(JSON.stringify({ type: "release", generation: this.generation } satisfies typeof relayReleaseSchema.Type)).catch(() => undefined);

    if (response !== undefined) await discardBody(response);
  }
}
