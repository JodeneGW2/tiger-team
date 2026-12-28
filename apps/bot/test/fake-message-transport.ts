import { toError } from "@tiger/core/error";
import type { DiscordMessage, DiscordMessagePageOptions, DiscordMessagePayload, DiscordMessageTransport } from "@tiger/core/discord";
import * as Effect from "effect/Effect";

export interface FakeMessageTransport {
  listMessages(channelId: string, limit: number, options?: DiscordMessagePageOptions): Promise<readonly DiscordMessage[]>;
  createMessage(channelId: string, payload: DiscordMessagePayload): Promise<DiscordMessage>;
  isRefusal?(error: Error): boolean;
  verifyHistoryReadable(channelId: string): Promise<boolean>;
}

export const effectTransport = (fake: FakeMessageTransport): DiscordMessageTransport => {
  const transport: DiscordMessageTransport = {
    listMessages: (channelId, limit, options) => Effect.tryPromise({ try: () => fake.listMessages(channelId, limit, options), catch: toError }),
    createMessage: (channelId, payload) => Effect.tryPromise({ try: () => fake.createMessage(channelId, payload), catch: toError }),
    verifyHistoryReadable: channelId => Effect.tryPromise({ try: () => fake.verifyHistoryReadable(channelId), catch: toError }),
  };

  const { isRefusal } = fake;

  return isRefusal === undefined ? transport : { ...transport, isRefusal: error => isRefusal.call(fake, error) };
};
