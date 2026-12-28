import type { Reminder, ZoneSource } from "../stores/reminder-store.ts";

export const OPEN_LIMIT = 20;

export const TEXT_LIMIT = 500;

export interface RemindMeSaveInput {
  readonly body: string;
  readonly dueAt: string;
  readonly zone: string;
  readonly zoneSource: ZoneSource;
  readonly now: string;
}

export type ClosedReminderStatus = "cancelled" | "sent" | "failed";

export type SaveResult =
  | { readonly kind: "saved"; readonly reminder: Reminder; readonly zoneSource: ZoneSource | null }
  | { readonly kind: "closed"; readonly status: ClosedReminderStatus }
  | { readonly kind: "conflict" }
  | { readonly kind: "full" };
