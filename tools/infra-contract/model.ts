export type BindingKind =
  | "d1"
  | "r2_bucket"
  | "queue"
  | "ai"
  | "browser"
  | "analytics_engine"
  | "workflow"
  | "durable_object_namespace"
  | "service"
  | "vpc_service"
  | "assets"
  | "text"
  | "secret"
  | "inherit";

export type StageKind = "prod" | "test";

export type WorkerId = "bot" | "fake-discord" | "agent";

export interface DeclaredBinding {
  readonly name: string;
  readonly kind: BindingKind;
  readonly className?: string | undefined;
  readonly service?: string | undefined;
  readonly entrypoint?: string | undefined;
  readonly text?: string | undefined;
  readonly dataset?: string | undefined;
}

export interface UndecodedBinding {
  readonly name?: string | undefined;
  readonly rawType?: string | undefined;
  readonly reason: string;
}

export interface ConsumerProperty {
  readonly name: string;
  readonly required: boolean;
  readonly expectedKinds: readonly BindingKind[];
  readonly typeText: string;
  readonly expectedClassName?: string | undefined;
  readonly compatibleClasses?: ReadonlySet<string> | undefined;
}

export interface ConsumerContract {
  readonly properties: ReadonlyMap<string, ConsumerProperty>;
  readonly exportedSymbols: ReadonlySet<string>;
}

export interface WorkerDeploymentSnapshot {
  readonly worker: WorkerId;
  readonly stage: StageKind;
  readonly stageName: string;
  readonly workerName: string;
  readonly main: string;
  readonly bundle?: boolean | undefined;
  readonly runWorkerFirst?: boolean | readonly string[] | undefined;
  readonly bindings: ReadonlyMap<string, DeclaredBinding>;
  readonly duplicateBindings: readonly string[];
  readonly undecodedBindings?: readonly UndecodedBinding[] | undefined;
  readonly adopt?: boolean | undefined;
  readonly removalPolicy?: string | undefined;
  readonly protectedResources: ReadonlyMap<string, string>;
  readonly workersDev?: {
    readonly enabled?: boolean | undefined;
    readonly previewsEnabled?: boolean | undefined;
  } | undefined;
  readonly domainName?: string | undefined;
  readonly domainAliases: readonly string[];
  readonly crons: readonly string[];
  readonly compatibility?: {
    readonly date?: string | undefined;
    readonly flags?: readonly string[] | undefined;
  } | undefined;
  readonly observability?: {
    readonly enabled?: boolean | undefined;
    readonly invocationLogs?: boolean | undefined;
  } | undefined;
  readonly resources: ReadonlySet<string>;
  readonly resourceNames: ReadonlyMap<string, string>;
  readonly outputs: ReadonlyMap<string, string>;
}

export interface AgentConfigSnapshot {
  readonly name: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly observabilityEnabled: boolean;
  readonly invocationLogs: boolean;
  readonly workersDev: boolean;
  readonly previewUrls: boolean;
  readonly aiBinding: string;
  readonly vars: Readonly<Record<string, string>>;
  readonly durableObjects: readonly { readonly name: string; readonly className: string }[];
  readonly migrationTags: readonly string[];
  readonly migrationSqliteClasses: readonly string[];
  readonly vpcServices: readonly { readonly binding: string; readonly serviceId: string }[];
}

export interface AgentGeneratedTypesSnapshot {
  readonly baseEnvProperties: ReadonlyMap<string, ConsumerProperty>;
  readonly globalDurableNamespaces: ReadonlySet<string>;
}

export interface RpcContractComparison {
  readonly requiredMethods: readonly string[];
  readonly implementedMethods: ReadonlySet<string>;
}

export type DriftFinding =
  | {
      readonly code: "missing_required_binding" | "undeclared_binding" | "duplicate_binding" | "undecoded_binding" | "secret_contract_drift" | "optional_unconditional_binding";
      readonly worker: WorkerId;
      readonly stage: StageKind;
      readonly binding: string;
      readonly detail: string;
    }
  | {
      readonly code: "binding_kind_mismatch";
      readonly worker: WorkerId;
      readonly stage: StageKind;
      readonly binding: string;
      readonly actual: BindingKind;
      readonly expected: readonly BindingKind[];
      readonly detail: string;
    }
  | {
      readonly code: "binding_class_mismatch";
      readonly worker: WorkerId;
      readonly stage: StageKind;
      readonly binding: string;
      readonly actual: string;
      readonly expected: string;
      readonly detail: string;
    }
  | {
      readonly code: "missing_class_export";
      readonly worker: WorkerId;
      readonly stage: StageKind;
      readonly binding: string;
      readonly symbol: string;
      readonly detail: string;
    }
  | {
      readonly code: "stage_policy_violation";
      readonly worker: WorkerId;
      readonly stage: StageKind;
      readonly rule: string;
      readonly detail: string;
    }
  | {
      readonly code: "cross_worker_service_mismatch";
      readonly worker: WorkerId;
      readonly stage: StageKind;
      readonly detail: string;
    }
  | {
      readonly code: "agent_config_drift";
      readonly worker: "agent";
      readonly detail: string;
    };

interface VerifyWorkerBindingsOptions {
  readonly snapshot: WorkerDeploymentSnapshot;
  readonly consumer: ConsumerContract;
  readonly allowedUndeclared?: ReadonlySet<string>;
  readonly stageKindOverrides?: ReadonlyMap<string, readonly BindingKind[]>;
}

export function verifyWorkerBindings(options: VerifyWorkerBindingsOptions): readonly DriftFinding[] {
  const { snapshot, consumer, allowedUndeclared = new Set<string>(), stageKindOverrides } = options;
  const findings: DriftFinding[] = [];

  for (const name of snapshot.duplicateBindings) {
    findings.push({
      code: "duplicate_binding",
      worker: snapshot.worker,
      stage: snapshot.stage,
      binding: name,
      detail: `${snapshot.worker} (${snapshot.stageName}) declares binding ${name} more than once.`,
    });
  }

  for (const undecoded of snapshot.undecodedBindings ?? []) {
    const bindingName = undecoded.name ?? "<unknown>";

    findings.push({
      code: "undecoded_binding",
      worker: snapshot.worker,
      stage: snapshot.stage,
      binding: bindingName,
      detail: `${snapshot.worker} (${snapshot.stageName}) declared binding ${bindingName} that could not be decoded (${undecoded.reason}).`,
    });
  }

  for (const property of consumer.properties.values()) {
    const declared = snapshot.bindings.get(property.name);

    if (declared === undefined) {
      if (property.required) {
        findings.push({
          code: "missing_required_binding",
          worker: snapshot.worker,
          stage: snapshot.stage,
          binding: property.name,
          detail: `${snapshot.worker} (${snapshot.stageName}) does not bind required consumer property ${property.name} (${property.typeText}).`,
        });
      }

      continue;
    }

    const accepted = stageKindOverrides?.get(property.name) ?? property.expectedKinds;

    if (!accepted.includes(declared.kind)) {
      findings.push({
        code: "binding_kind_mismatch",
        worker: snapshot.worker,
        stage: snapshot.stage,
        binding: property.name,
        actual: declared.kind,
        expected: accepted,
        detail: `${snapshot.worker} (${snapshot.stageName}) binds ${property.name} as ${declared.kind}, but consumer expects ${accepted.join(" | ")} (${property.typeText}).`,
      });
    }
  }

  for (const declared of snapshot.bindings.values()) {
    if (!consumer.properties.has(declared.name) && !allowedUndeclared.has(declared.name)) {
      findings.push({
        code: "undeclared_binding",
        worker: snapshot.worker,
        stage: snapshot.stage,
        binding: declared.name,
        detail: `${snapshot.worker} (${snapshot.stageName}) binds ${declared.name} (${declared.kind}), which is not declared on its consumer Env interface.`,
      });
    }

    if (declared.kind === "workflow" || declared.kind === "durable_object_namespace") {
      if (declared.className === undefined) {
        findings.push({
          code: "undecoded_binding",
          worker: snapshot.worker,
          stage: snapshot.stage,
          binding: declared.name,
          detail: `${snapshot.worker} (${snapshot.stageName}) binds ${declared.name} (${declared.kind}) without a resolvable className.`,
        });
      } else if (!consumer.exportedSymbols.has(declared.className)) {
        findings.push({
          code: "missing_class_export",
          worker: snapshot.worker,
          stage: snapshot.stage,
          binding: declared.name,
          symbol: declared.className,
          detail: `${snapshot.worker} (${snapshot.stageName}) binds ${declared.name} to class ${declared.className}, which is not exported by ${snapshot.main}.`,
        });
      } else {
        const property = consumer.properties.get(declared.name);

        if (property !== undefined) {
          const expectedMismatch = property.expectedClassName !== undefined && property.expectedClassName !== declared.className;
          const incompatible = property.compatibleClasses !== undefined && !property.compatibleClasses.has(declared.className);

          if (expectedMismatch || incompatible) {
            const expected = property.expectedClassName ?? [...(property.compatibleClasses ?? [])].toSorted().join(" | ");

            findings.push({
              code: "binding_class_mismatch",
              worker: snapshot.worker,
              stage: snapshot.stage,
              binding: declared.name,
              actual: declared.className,
              expected,
              detail: `${snapshot.worker} (${snapshot.stageName}) binds ${declared.name} to class ${declared.className}, but consumer Env expects ${expected === "" ? property.typeText : expected} (${property.typeText}).`,
            });
          }
        }
      }
    }
  }

  return findings;
}

interface VerifyUnconditionalBindingSymmetryOptions {
  readonly prod: WorkerDeploymentSnapshot;
  readonly test: WorkerDeploymentSnapshot;
  readonly consumer: ConsumerContract;
  readonly allowedUndeclared?: ReadonlySet<string>;
  readonly allowedOptional?: ReadonlySet<string>;
}

function isSecretBindingKind(kind: BindingKind): boolean {
  return kind === "secret" || kind === "inherit";
}

export function verifyUnconditionalBindingSymmetry(
  options: VerifyUnconditionalBindingSymmetryOptions,
): readonly DriftFinding[] {
  const {
    prod,
    test,
    consumer,
    allowedUndeclared = new Set<string>(),
    allowedOptional = new Set<string>(),
  } = options;

  const findings: DriftFinding[] = [];

  for (const [name, prodBinding] of prod.bindings.entries()) {
    const testBinding = test.bindings.get(name);

    if (testBinding === undefined) continue;

    if (allowedUndeclared.has(name) || allowedOptional.has(name)) continue;

    if (isSecretBindingKind(prodBinding.kind) || isSecretBindingKind(testBinding.kind)) continue;

    const property = consumer.properties.get(name);

    if (property !== undefined && !property.required) {
      findings.push({
        code: "optional_unconditional_binding",
        worker: prod.worker,
        stage: prod.stage,
        binding: name,
        detail: `${prod.worker} unconditionally binds ${name} (${prodBinding.kind} in prod, ${testBinding.kind} in test), but its consumer Env declares ${name} optional (${property.typeText}).`,
      });
    }
  }

  return findings;
}

export function verifyFakeEntrypoints(
  botTestSnapshot: WorkerDeploymentSnapshot,
  fakeConsumer: ConsumerContract,
): readonly DriftFinding[] {
  const findings: DriftFinding[] = [];

  for (const undecoded of botTestSnapshot.undecodedBindings ?? []) {
    if (undecoded.rawType !== undefined && undecoded.rawType !== "service" && undecoded.rawType !== "self_service") continue;

    const bindingName = undecoded.name ?? "<unknown>";

    findings.push({
      code: "undecoded_binding",
      worker: "fake-discord",
      stage: botTestSnapshot.stage,
      binding: bindingName,
      detail: `Bot (${botTestSnapshot.stageName}) declared service binding ${bindingName} that could not be decoded (${undecoded.reason}).`,
    });
  }

  for (const binding of botTestSnapshot.bindings.values()) {
    if (binding.kind !== "service" || binding.entrypoint === undefined) continue;

    if (!fakeConsumer.exportedSymbols.has(binding.entrypoint)) {
      findings.push({
        code: "missing_class_export",
        worker: "fake-discord",
        stage: botTestSnapshot.stage,
        binding: binding.name,
        symbol: binding.entrypoint,
        detail: `Bot (${botTestSnapshot.stageName}) binds ${binding.name} to entrypoint ${binding.entrypoint}, which FakeDiscord does not export.`,
      });
    }
  }

  return findings;
}

interface VerifyBotStagePolicyOptions {
  readonly prod: WorkerDeploymentSnapshot;
  readonly test: WorkerDeploymentSnapshot;
}

const TEST_ONLY_BOT_BINDINGS = ["DISCORD_FAKE", "E2E_KEY", "E2E_FAST_WORKFLOW"] as const;

const PROD_ONLY_BOT_BINDINGS = ["PI_AGENT", "ALERT_WEBHOOK_SECRET", "BROWSER"] as const;

const PROD_ONLY_RESOURCES = ["IssueAlertWebhook", "IssueAlertPolicy", "IssueAlertAutomation"] as const;

const PROTECTED_BOT_RESOURCES = ["Db", "Files", "Bot"] as const;

const EXPECTED_PROD_RESOURCE_NAMES = {
  Bot: "tiger-team",
  Db: "tiger-team-db",
  Files: "tiger-team-files",
  Jobs: "tiger-team-jobs",
  DeadJobs: "tiger-team-jobs-dlq",
} as const;

export function verifyBotStagePolicy(options: VerifyBotStagePolicyOptions): readonly DriftFinding[] {
  const { prod, test } = options;
  const findings: DriftFinding[] = [];

  const report = (stage: StageKind, rule: string, detail: string): void => {
    findings.push({ code: "stage_policy_violation", worker: "bot", stage, rule, detail });
  };

  for (const binding of TEST_ONLY_BOT_BINDINGS) {
    if (prod.bindings.has(binding)) {
      report("prod", "no-test-bindings-in-prod", `Production Bot binds test-only binding ${binding}.`);
    }

    if (!test.bindings.has(binding)) {
      report("test", "test-bindings-present", `Test Bot (${test.stageName}) omits expected test binding ${binding}.`);
    }
  }

  for (const binding of PROD_ONLY_BOT_BINDINGS) {
    if (!prod.bindings.has(binding)) {
      report("prod", "prod-bindings-present", `Production Bot omits expected production binding ${binding}.`);
    }

    if (test.bindings.has(binding)) {
      report("test", "no-prod-only-bindings-in-test", `Test Bot (${test.stageName}) binds production-only binding ${binding}.`);
    }
  }

  if (prod.resources.has("FakeDiscord")) {
    report("prod", "no-fake-discord-in-prod", "Production stack must not declare FakeDiscord.");
  }

  if (!test.resources.has("FakeDiscord")) {
    report("test", "fake-discord-in-test", `Test stack (${test.stageName}) must declare FakeDiscord.`);
  }

  for (const resourceId of PROD_ONLY_RESOURCES) {
    if (!prod.resources.has(resourceId)) {
      report("prod", "prod-alert-resources", `Production stack omits expected resource ${resourceId}.`);
    }

    if (test.resources.has(resourceId)) {
      report("test", "no-prod-alert-resources-in-test", `Test stack (${test.stageName}) must not declare production resource ${resourceId}.`);
    }
  }

  for (const [logicalId, expectedName] of Object.entries(EXPECTED_PROD_RESOURCE_NAMES)) {
    const actualProd = prod.resourceNames.get(logicalId);

    if (actualProd !== expectedName) {
      report("prod", "prod-resource-name", `Production ${logicalId} name is ${actualProd ?? "missing"}, expected ${expectedName}.`);
    }

    const expectedTest = `${expectedName}-${test.stageName}`;
    const actualTest = test.resourceNames.get(logicalId);

    if (actualTest !== expectedTest) {
      report("test", "test-resource-name", `Test ${logicalId} name is ${actualTest ?? "missing"}, expected ${expectedTest}.`);
    }
  }

  const prodFunnel = prod.bindings.get("FUNNEL")?.dataset;

  if (prodFunnel !== "tiger_team_apply_funnel") {
    report("prod", "prod-funnel-dataset", `Production FUNNEL dataset is ${prodFunnel ?? "missing"}, expected tiger_team_apply_funnel.`);
  }

  for (const snapshot of [prod, test]) {
    if (snapshot.workersDev?.previewsEnabled !== false) {
      report(snapshot.stage, "previews-disabled", `Bot (${snapshot.stageName}) must keep workersDev.previewsEnabled set to false.`);
    }

    const expectedDlq = snapshot.resourceNames.get("DeadJobs");
    const dlqBinding = snapshot.bindings.get("JOBS_DLQ_NAME");

    if (expectedDlq === undefined || dlqBinding?.kind !== "text" || dlqBinding.text !== expectedDlq) {
      report(
        snapshot.stage,
        "jobs-dlq-name",
        `Bot (${snapshot.stageName}) JOBS_DLQ_NAME is ${dlqBinding?.text ?? "missing"}, expected DeadJobs queue ${expectedDlq ?? "missing"}.`,
      );
    }
  }

  if (prod.domainName !== "tigerteam.gg" || !prod.domainAliases.includes("www.tigerteam.gg")) {
    report("prod", "prod-domain", `Production Bot domain must remain tigerteam.gg with alias www.tigerteam.gg.`);
  }

  if (test.domainName !== undefined) {
    report("test", "no-domain-in-test", `Test Bot (${test.stageName}) must not attach custom domain ${test.domainName}.`);
  }

  if (prod.crons.length === 0) {
    report("prod", "prod-crons", "Production Bot must define cron triggers.");
  }

  if (test.crons.length !== 0) {
    report("test", "no-test-crons", `Test Bot (${test.stageName}) must not define cron triggers.`);
  }

  for (const logicalId of PROTECTED_BOT_RESOURCES) {
    const prodPolicy = prod.protectedResources.get(logicalId);

    if (prodPolicy !== "protect") {
      report("prod", "prod-deletion-protection", `Production ${logicalId} removal policy is ${prodPolicy ?? "unset"}, expected protect.`);
    }

    const testPolicy = test.protectedResources.get(logicalId);

    if (testPolicy === "protect") {
      report("test", "test-destroyable", `Test ${logicalId} (${test.stageName}) must not enable production deletion protection.`);
    }
  }

  if (prod.bindings.get("DISCORD_STANDBY")?.text !== "on") {
    report("prod", "prod-standby", "Production Bot must keep DISCORD_STANDBY set to on.");
  }

  if (test.bindings.get("DISCORD_STANDBY")?.text !== "off") {
    report("test", "test-standby-off", `Test Bot (${test.stageName}) must keep DISCORD_STANDBY set to off.`);
  }

  if (test.bindings.get("DISCORD_ACTIVITY_MODE")?.text !== "disabled") {
    report("test", "test-activity-disabled", `Test Bot (${test.stageName}) must keep DISCORD_ACTIVITY_MODE set to disabled.`);
  }

  if (prod.bindings.get("PUBLIC_SITE_ORIGIN")?.text !== "https://tigerteam.gg") {
    report("prod", "prod-site-origin", "Production Bot must keep PUBLIC_SITE_ORIGIN set to https://tigerteam.gg.");
  }

  const testOrigin = test.bindings.get("PUBLIC_SITE_ORIGIN")?.text;

  if (testOrigin === "https://tigerteam.gg" || !testOrigin?.includes(test.workerName)) {
    report("test", "test-site-origin", `Test Bot (${test.stageName}) PUBLIC_SITE_ORIGIN must target its test worker, got ${testOrigin ?? "missing"}.`);
  }

  return findings;
}

interface VerifyBotSecretContractOptions {
  readonly snapshot: WorkerDeploymentSnapshot;
  readonly expectedInherited: readonly string[];
  readonly allProtectedNames: readonly string[];
  readonly consumer: ConsumerContract;
}

export function verifyBotSecretContract(options: VerifyBotSecretContractOptions): readonly DriftFinding[] {
  const { snapshot, expectedInherited, allProtectedNames, consumer } = options;
  const findings: DriftFinding[] = [];

  const report = (binding: string, detail: string): void => {
    findings.push({ code: "secret_contract_drift", worker: "bot", stage: snapshot.stage, binding, detail });
  };

  const expectedSet = new Set(expectedInherited);

  for (const name of expectedInherited) {
    const declared = snapshot.bindings.get(name);

    if (declared === undefined) {
      report(name, `Bot (${snapshot.stageName}) omits expected inherited secret ${name}.`);

      continue;
    }

    if (declared.kind !== "inherit" || declared.text !== undefined) {
      report(name, `Bot (${snapshot.stageName}) must inherit ${name} without a literal value, got kind ${declared.kind}.`);
    }

    const consumerProp = consumer.properties.get(name);

    if (consumerProp === undefined || !consumerProp.expectedKinds.includes("inherit")) {
      report(name, `Protected secret ${name} is not declared as a string binding on Bot consumer Env.`);
    }
  }

  for (const name of allProtectedNames) {
    if (!expectedSet.has(name) && snapshot.bindings.has(name)) {
      report(name, `Bot (${snapshot.stageName}) binds disabled optional secret ${name}.`);
    }
  }

  return findings;
}

interface VerifyAgentContractOptions {
  readonly config: AgentConfigSnapshot;
  readonly generatedTypes: AgentGeneratedTypesSnapshot;
  readonly consumer: ConsumerContract;
  readonly rpcContract: RpcContractComparison;
  readonly prod: WorkerDeploymentSnapshot;
  readonly test: WorkerDeploymentSnapshot;
  readonly release: string;
  readonly bundleMain: string;
  readonly botProdSnapshot: WorkerDeploymentSnapshot;
}

type AgentStageRule = readonly [rule: string, ok: boolean, detail: string];

function sameStrings(actual: readonly string[] | undefined, expected: readonly string[]): boolean {
  return actual !== undefined && actual.length === expected.length && expected.every((value, index) => actual[index] === value);
}

function verifyAgentStage(
  snapshot: WorkerDeploymentSnapshot,
  config: AgentConfigSnapshot,
  release: string,
  bundleMain: string,
): readonly DriftFinding[] {
  const prod = snapshot.stage === "prod";
  const expectedName = prod ? config.name : `${config.name}-${snapshot.stageName}`;
  const outputName = snapshot.outputs.get("workerName");
  const schema = snapshot.bindings.get("PI_SCHEMA_ID");
  const dsn = snapshot.bindings.get("SENTRY_DSN");

  const expectedText = new Map<string, string>([
    ...Object.entries(config.vars),
    ["MODEL_FALLBACK_ID", prod ? config.vars["MODEL_FALLBACK_ID"] ?? "" : ""],
    ["PI_RELEASE_ID", release],
    ["SENTRY_RELEASE", release],
    ["SENTRY_ENVIRONMENT", prod ? "production" : "test"],
  ]);

  const rules: AgentStageRule[] = [
    ["agent-name", snapshot.workerName === expectedName, `must be named ${expectedName}, got ${snapshot.workerName}.`],
    ["stack-output", outputName === snapshot.workerName, `stack output workerName must resolve to ${snapshot.workerName}, got ${outputName ?? "missing"}.`],
    [
      "prebuilt-bundle",
      snapshot.bundle === false && snapshot.main === bundleMain,
      `must deploy ${bundleMain} with bundle: false, got ${snapshot.main} with bundle: ${String(snapshot.bundle)}.`,
    ],
    ["no-domain", snapshot.domainName === undefined, `must not attach custom domain ${snapshot.domainName ?? ""}.`],
    [
      "previews-disabled",
      snapshot.workersDev?.enabled === false && snapshot.workersDev.previewsEnabled === false,
      "must keep workers.dev and preview URLs disabled.",
    ],
    ["adopt-existing", snapshot.adopt === true, "must keep adopt(true) to preserve Durable Object namespaces."],
    prod
      ? ["prod-deletion-protection", snapshot.removalPolicy === "protect", `removal policy is ${snapshot.removalPolicy ?? "unset"}, expected protect.`]
      : ["test-destroyable", snapshot.removalPolicy !== "protect", "must not enable production deletion protection."],
    ["schema-id", schema?.kind === "text" && (schema.text ?? "") !== "", "must bind PI_SCHEMA_ID as text for release verification."],
    ["sentry-dsn", dsn === undefined || (prod && dsn.kind === "secret"), "must bind SENTRY_DSN only in production and only as a secret."],
    [
      "no-incident-hooks",
      !snapshot.bindings.has("SENTRY_WEBHOOK_SECRET") && !snapshot.bindings.has("SENTRY_INCIDENTS_ENABLED"),
      "must not bind the Bot-only Sentry incident webhook.",
    ],
    [
      "compatibility-date",
      snapshot.compatibility?.date === config.compatibilityDate,
      `must keep compatibility date ${config.compatibilityDate}, got ${snapshot.compatibility?.date ?? "missing"}.`,
    ],
    [
      "compatibility-flags",
      sameStrings(snapshot.compatibility?.flags, config.compatibilityFlags),
      `must keep compatibility flags ${JSON.stringify(config.compatibilityFlags)}, got ${JSON.stringify(snapshot.compatibility?.flags ?? [])}.`,
    ],
    [
      "observability",
      snapshot.observability?.enabled === config.observabilityEnabled && snapshot.observability?.invocationLogs === config.invocationLogs,
      `must keep observability enabled=${String(config.observabilityEnabled)} and invocationLogs=${String(config.invocationLogs)}.`,
    ],
    ["ai-binding", snapshot.bindings.get(config.aiBinding)?.kind === "ai", `must bind ${config.aiBinding} to Workers AI.`],
  ];

  for (const [name, value] of expectedText) {
    const binding = snapshot.bindings.get(name);

    rules.push([
      "text-binding",
      binding?.kind === "text" && binding.text === value,
      `must bind ${name} as text ${JSON.stringify(value)}, got ${binding?.kind ?? "missing"}${binding?.kind === "text" ? " with another value" : ""}.`,
    ]);
  }

  for (const entry of config.durableObjects) {
    const binding = snapshot.bindings.get(entry.name);

    rules.push([
      "durable-object",
      binding?.kind === "durable_object_namespace" && binding.className === entry.className,
      `must bind ${entry.name} to Durable Object class ${entry.className}, got ${binding?.className ?? "missing"}.`,
    ]);
  }

  for (const gateway of config.vpcServices) {
    const binding = snapshot.bindings.get(gateway.binding);

    rules.push(
      prod
        ? [
            "prod-vpc-service",
            binding?.kind === "vpc_service" && binding.service === gateway.serviceId,
            `must bind ${gateway.binding} to VPC service ${gateway.serviceId}, got ${binding?.service ?? "missing"}.`,
          ]
        : ["no-vpc-in-test", binding === undefined, `must not bind production VPC service ${gateway.binding}.`],
    );
  }

  return rules.flatMap(([rule, ok, detail]): DriftFinding[] =>
    ok
      ? []
      : [{ code: "stage_policy_violation", worker: "agent", stage: snapshot.stage, rule, detail: `PiAgent (${snapshot.stageName}) ${detail}` }],
  );
}

export function verifyAgentContract(options: VerifyAgentContractOptions): readonly DriftFinding[] {
  const { config, generatedTypes, consumer, rpcContract, prod, test, release, bundleMain, botProdSnapshot } = options;
  const findings: DriftFinding[] = [];

  const report = (detail: string): void => {
    findings.push({ code: "agent_config_drift", worker: "agent", detail });
  };

  if (config.workersDev || config.previewUrls) {
    report("apps/agent/scripts/agent-config.ts must keep workers_dev and preview_urls set to false.");
  }

  const seenMigrationTags = new Set<string>();

  for (const tag of config.migrationTags) {
    if (seenMigrationTags.has(tag)) {
      report(`apps/agent/scripts/agent-config.ts has duplicate migration tag ${tag}.`);
    }

    seenMigrationTags.add(tag);
  }

  const bindingClasses = new Set(config.durableObjects.map(item => item.className));
  const migrationClasses = new Set(config.migrationSqliteClasses);

  for (const className of bindingClasses) {
    if (!migrationClasses.has(className)) {
      report(`Durable Object class ${className} in apps/agent/scripts/agent-config.ts has no SQLite migration entry.`);
    }

    if (!generatedTypes.globalDurableNamespaces.has(className)) {
      report(`Durable Object class ${className} is missing from Cloudflare.GlobalProps.durableNamespaces in apps/agent/worker-configuration.d.ts.`);
    }
  }

  for (const className of migrationClasses) {
    if (!bindingClasses.has(className)) {
      report(`SQLite migration class ${className} in apps/agent/scripts/agent-config.ts has no durable_objects binding.`);
    }
  }

  for (const className of generatedTypes.globalDurableNamespaces) {
    if (!bindingClasses.has(className)) {
      report(`apps/agent/worker-configuration.d.ts lists durable namespace ${className}, which is absent from apps/agent/scripts/agent-config.ts.`);
    }
  }

  const expectedFromConfig = new Map<string, BindingKind>();

  for (const key of Object.keys(config.vars)) expectedFromConfig.set(key, "text");
  expectedFromConfig.set(config.aiBinding, "ai");

  for (const entry of config.durableObjects) expectedFromConfig.set(entry.name, "durable_object_namespace");

  for (const gateway of config.vpcServices) expectedFromConfig.set(gateway.binding, "vpc_service");

  for (const [name, kind] of expectedFromConfig.entries()) {
    const generated = generatedTypes.baseEnvProperties.get(name);

    if (generated === undefined) {
      report(`Agent config binding ${name} (${kind}) is missing from __BaseEnv_Env in apps/agent/worker-configuration.d.ts.`);

      continue;
    }

    if (!generated.expectedKinds.includes(kind)) {
      report(`apps/agent/worker-configuration.d.ts types ${name} as ${generated.typeText}, which does not match agent config kind ${kind}.`);
    }
  }

  for (const name of generatedTypes.baseEnvProperties.keys()) {
    if (!expectedFromConfig.has(name)) {
      report(`apps/agent/worker-configuration.d.ts declares stale binding ${name} that is absent from apps/agent/scripts/agent-config.ts.`);
    }
  }

  const allowedUndeclared = new Set(["PI_SCHEMA_ID"]);
  const prodOnly = new Set(config.vpcServices.map(gateway => gateway.binding));

  const testConsumer: ConsumerContract = {
    ...consumer,
    properties: new Map(
      [...consumer.properties].map(([name, property]) => [name, prodOnly.has(name) ? { ...property, required: false } : property]),
    ),
  };

  findings.push(
    ...verifyAgentStage(prod, config, release, bundleMain),
    ...verifyAgentStage(test, config, release, bundleMain),
    ...verifyWorkerBindings({ snapshot: prod, consumer, allowedUndeclared }),
    ...verifyWorkerBindings({ snapshot: test, consumer: testConsumer, allowedUndeclared }),
    ...verifyUnconditionalBindingSymmetry({ prod, test, consumer, allowedUndeclared }),
  );

  const piBinding = botProdSnapshot.bindings.get("PI_AGENT");

  if (piBinding?.kind !== "service" || piBinding.service !== prod.workerName) {
    findings.push({
      code: "cross_worker_service_mismatch",
      worker: "bot",
      stage: "prod",
      detail: `Production Bot PI_AGENT service target is ${piBinding?.service ?? "missing"}, expected agent Worker ${prod.workerName}.`,
    });
  }

  for (const method of rpcContract.requiredMethods) {
    if (!rpcContract.implementedMethods.has(method)) {
      findings.push({
        code: "cross_worker_service_mismatch",
        worker: "agent",
        stage: "prod",
        detail: `apps/agent/src/worker.ts default entrypoint omits required PiBotService RPC method ${method}.`,
      });
    }
  }

  return findings;
}

export function formatFindings(findings: readonly DriftFinding[]): string {
  return findings.map(finding => `[${finding.code}] ${finding.detail}`).join("\n");
}
