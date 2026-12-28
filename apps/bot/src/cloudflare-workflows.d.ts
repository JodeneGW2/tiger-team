declare module "cloudflare:workers" {
  export const env: unknown;

  export abstract class WorkerEntrypoint<Environment = unknown> {
    protected readonly env: Environment;
  }

  export interface WorkflowEvent<Payload> {
    readonly payload: Payload;
    readonly timestamp: Date;
    readonly instanceId: string;
  }

  export interface WorkflowStepConfig {
    readonly retries?: { readonly limit: number; readonly delay: string | number; readonly backoff?: "constant" | "linear" | "exponential" };
    readonly timeout?: string | number;
  }

  export interface WorkflowStep {
    do<Result>(name: string, callback: () => Promise<Result>): Promise<Result>;
    do<Result>(name: string, config: WorkflowStepConfig, callback: () => Promise<Result>): Promise<Result>;
    sleep(name: string, duration: string | number): Promise<void>;
    sleepUntil(name: string, timestamp: Date | number): Promise<void>;
  }

  export abstract class WorkflowEntrypoint<Environment, Payload, Result = unknown> {
    protected readonly env: Environment;
    public abstract run(event: Readonly<WorkflowEvent<Payload>>, step: WorkflowStep): Promise<Result>;
  }

  export interface DurableObjectStorage {
    get<Value>(key: string): Promise<Value | undefined>;
    put<Value>(key: string, value: Value): Promise<void>;
    delete(key: string): Promise<boolean>;
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    deleteAlarm(): Promise<void>;
    transactionSync<T>(closure: () => T): T;
    readonly sql: {
      exec<Row extends { readonly [column: string]: string | number | null }>(query: string, ...bindings: (string | number | null)[]): { toArray(): Row[] };
    };
  }

  export interface DurableObjectState {
    readonly storage: DurableObjectStorage;
    waitUntil(promise: Promise<unknown>): void;
  }

  export abstract class DurableObject<Environment = unknown> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Environment;
    constructor(ctx: DurableObjectState, env: Environment);
    alarm?(): Promise<void>;
  }
}

interface Response {
  readonly webSocket?: WorkerWebSocket | null;
}

interface WorkerWebSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { readonly code: number }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

declare class HTMLRewriter {
  on(selector: string, handlers: {
    element(element: { setInnerContent(content: Response, options: { readonly html: boolean }): void }): void;
  }): HTMLRewriter;
  transform(response: Response): Response;
}

interface DurableObjectState<Props = unknown> {
  readonly storage: import("cloudflare:workers").DurableObjectStorage;
  waitUntil(promise: Promise<unknown>): void;
}
