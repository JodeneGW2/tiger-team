import { createTelemetry, type TelemetryAttributes, type TelemetryBreadcrumb, type TelemetryService, type TelemetrySink } from "./telemetry.ts";

export interface SentryClient {
  captureException(
    exception: Error,
    hint: { readonly tags: Readonly<Record<string, string>>; readonly fingerprint: string[] },
  ): void;
  addBreadcrumb?(breadcrumb: TelemetryBreadcrumb): void;
  readonly logger: {
    info(name: string, attributes: TelemetryAttributes): void;
  };
  startSpan<T>(
    options: { readonly name: string; readonly op: string; readonly attributes: Readonly<Record<string, string>> },
    run: () => T,
  ): T;
}

export function sentryTelemetrySink(sentry: SentryClient): TelemetrySink {
  return {
    failure(area, step, code, cause) {
      sentry.captureException(cause ?? new Error(code), { tags: { area, step, failure: code }, fingerprint: [area, step, code] });
    },
    event(name, attributes) {
      sentry.logger.info(name, attributes);
      sentry.addBreadcrumb?.({ category: "tiger.event", level: "info", type: "default", message: name, data: attributes });
    },
    step(area, step, run) {
      return sentry.startSpan({ name: `${area} ${step}`, op: "tiger.step", attributes: { "tiger.area": area, "tiger.step": step } }, run);
    },
  };
}

export function createSentryTelemetry(sentry: SentryClient): TelemetryService {
  return createTelemetry(sentryTelemetrySink(sentry));
}
