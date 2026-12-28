import type { eventBootstrapSchema } from "./events.ts";

export type EventBootstrap = typeof eventBootstrapSchema.Type;

export interface EventTransport {
  readonly surface: "website" | "activity";
  connect(): Promise<EventBootstrap | null>;
  request(path: string, init: RequestInit): Promise<Response>;
  logout(csrfToken: string): Promise<void>;
  clear(): void;
  onDisconnect(listener: () => void): void;
  openWebsite(): Promise<void>;
}
