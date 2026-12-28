export const INCIDENT_KINDS = ["wrong_delivery", "correction", "undelivered", "conflict", "other"] as const;

export type IncidentKind = typeof INCIDENT_KINDS[number];

export const MANUAL_INCIDENT_LABELS = {
  wrong_delivery: "Wrong delivery",
  correction: "Correction",
  undelivered: "Not delivered",
  other: "Other",
} as const;
