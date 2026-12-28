export type FunnelStep = "start" | "answer" | "stop_age" | "stop_schedule" | "discord" | "sent";

export interface FunnelDataset {
  writeDataPoint(point: { readonly blobs: readonly string[]; readonly doubles: readonly number[]; readonly indexes: readonly string[] }): void;
}

interface FunnelQuestion {
  readonly key: string;
  readonly number: number;
}

const DRAFT_HASH_LENGTH = 32;

export function recordFunnel(dataset: FunnelDataset | undefined, step: FunnelStep, draftHash: string, question?: FunnelQuestion): void {
  if (dataset === undefined) return;

  try {
    dataset.writeDataPoint({
      blobs: [step, question?.key ?? "", draftHash.slice(0, DRAFT_HASH_LENGTH)],
      doubles: [question?.number ?? 0],
      indexes: [question === undefined ? step : `${step}:${question.key}`],
    });
  } catch {
  }
}
