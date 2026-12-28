import { DurableObject } from "cloudflare:workers";
import { DiscordStandby, type Ingress, type IngressResult, type StandbyEnv } from "./discord-standby.ts";
import { workerSocket } from "./worker-socket.ts";

export class DiscordGateway extends DurableObject<StandbyEnv> {
  private readonly standby: DiscordStandby;

  public constructor(ctx: DurableObject["ctx"], env: StandbyEnv) {
    super(ctx, env);
    this.standby = new DiscordStandby({ env, storage: ctx.storage, transport: fetch, connect: url => workerSocket(url, fetch), background: work => ctx.waitUntil(work) });
  }

  public handle(body: Ingress): Promise<IngressResult> {
    return this.standby.handle(body);
  }

  public ensure(): Promise<void> {
    return this.standby.tick();
  }

  public override async alarm(): Promise<void> {
    await this.standby.tick();
  }
}
