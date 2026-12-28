import type { InstanceStatus } from "@cloudflare/workers-types";

interface ReadableWorkflowBinding {
  get?(id: string): Promise<WorkflowInstanceHandle>;
}

export interface WorkflowInstanceHandle {
  status(): Promise<{ readonly status: WorkflowInstanceStatus }>;
  terminate(): Promise<void>;
}

export type WorkflowInstanceStatus = InstanceStatus["status"];

const LIVE_STATUSES: readonly WorkflowInstanceStatus[] = ["running", "waiting", "paused", "waitingForPause", "rollingBack"];

export function isLiveWorkflowStatus(status: WorkflowInstanceStatus): boolean {
  return LIVE_STATUSES.includes(status);
}

export async function readWorkflowStatus(binding: ReadableWorkflowBinding, id: string): Promise<WorkflowInstanceStatus | null> {
  const get = binding.get;

  if (get === undefined) return null;

  try {
    const handle = await get.call(binding, id);
    const status = await handle.status();

    return status.status;
  } catch {
    return null;
  }
}

export async function terminateWorkflowInstance(binding: ReadableWorkflowBinding, id: string): Promise<void> {
  const get = binding.get;

  if (get === undefined) return;

  try {
    const handle = await get.call(binding, id);
    await handle.terminate();
  } catch {
  }
}
