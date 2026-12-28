import assert from "node:assert/strict";
import { test } from "node:test";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { adminTool } from "../src/capabilities/admin-tools.ts";
import { defineAgentContract, textTool, toolDefinition } from "../src/capabilities/agent.ts";
import { projectAwayFileTool } from "../src/capabilities/away-file.ts";
import { projectAwayRemoveTool } from "../src/capabilities/away-remove.ts";
import { chatTool, plannerTool, type Chat } from "../src/capabilities/chat-tool.ts";
import { defineContract, implement, InvalidInput, Refusal } from "../src/capabilities/contract.ts";
import { projection, wireTool } from "../src/capabilities/projection.ts";
import { parseArguments } from "../src/capabilities/tool-call.ts";

import { runCapability as run, runPure } from "./run-effect.ts";

const BOOM = new Error("synthetic fault");

const Done = Schema.Struct({ id: Schema.String, done: Schema.Boolean });

const Refused = Schema.Struct({ status: Schema.Literal("refused"), message: Schema.String });

const annotations = { readOnly: true } as const;

function answer(id: string): Effect.Effect<typeof Done.Type, typeof Refused.Type> {
  if (id === "no") return Effect.fail({ status: "refused", message: "No." });

  if (id === "die") return Effect.die(BOOM);

  return Effect.succeed({ id, done: true });
}

const required = Schema.Struct({ id: Schema.String });

const optional = Schema.Struct({ id: Schema.optionalKey(Schema.String) });

const parameters = { type: "object", properties: { id: { type: "string" } }, additionalProperties: false };

const agentContract = defineAgentContract({ name: "ah_price", description: "agent probe", input: required, output: Done, failure: Refused, annotations });

const agentProbe = implement(agentContract, ({ id }) => answer(id));

const chatContract = (mode: Chat["arguments"]) => {
  const chat: Chat = mode === "none" ? { arguments: "none" } : { arguments: mode, invalid: "Bad arguments." };

  return defineContract({ name: "chat_probe", description: "chat probe", parameters, input: mode === "none" ? required : optional, output: Done, failure: Refused, annotations, chat });
};

const chatProbe = (mode: Chat["arguments"]) => implement(chatContract(mode), ({ id = "ok" }) => answer(id));

const plannerProbeContract = defineContract({ name: "planner_probe", description: "planner probe", parameters, input: required, output: Done, failure: Refused, annotations });

const plannerProbe = implement(plannerProbeContract, ({ id }) => answer(id));

const none = Context.empty();

const invalidMessage = async (args: string) => {
  const result = await run(agentProbe, JSON.parse(args), none);

  return Result.isFailure(result) && result.failure instanceof InvalidInput ? result.failure.message : assert.fail("the arguments decoded");
};

const text = (result: typeof Done.Type | typeof Refused.Type) => "id" in result ? `answer ${result.id}` : `refusal ${result.message}`;

test("chat checks access on each call before it reports argument errors or binds services", async () => {
  let allowed = false;
  let bindings = 0;

  const tool = chatTool(chatProbe("required"), () => {
    bindings += 1;

    return none;
  }, () => Effect.promise(async () => allowed ? null : { error: "Denied." }));

  assert.equal(await runPure(tool.run("not json")), JSON.stringify({ error: "Denied." }));
  assert.equal(bindings, 0);
  allowed = true;
  assert.equal(await runPure(tool.run("{}")), JSON.stringify({ id: "ok", done: true }));
  allowed = false;
  assert.equal(await runPure(tool.run("{}")), JSON.stringify({ error: "Denied." }));
  assert.equal(bindings, 1);
});

test("the agent tool adds the text of a result and of a refusal, and says what an argument lacks", async () => {
  const tool = textTool(agentProbe, none, text);

  assert.deepEqual(tool.definition, toolDefinition(agentContract));
  assert.equal(tool.access, "read");
  assert.equal(await runPure(tool.run("{\"id\":\"ok\"}")), "{\"id\":\"ok\",\"done\":true,\"text\":\"answer ok\"}");
  assert.equal(await runPure(tool.run("{\"id\":\"no\"}")), "{\"status\":\"refused\",\"message\":\"No.\",\"text\":\"refusal No.\"}");
  assert.equal(await runPure(tool.run("{\"id\":5}")), JSON.stringify({ error: `The arguments do not fit ah_price: ${await invalidMessage("{\"id\":5}")}` }));
  assert.equal(await runPure(tool.run("not json")), JSON.stringify({ error: `The arguments do not fit ah_price: ${await invalidMessage("{}")}` }));
  assert.equal(await runPure(tool.run("\"text\"")), "{\"error\":\"The arguments must be a JSON object.\"}");
  await assert.rejects(runPure(tool.run("{\"id\":\"die\"}")), error => error === BOOM);
});

test("the chat tool reads its arguments by mode and keeps every other fault apart", async () => {
  const invalid = "{\"error\":\"Bad arguments.\"}";
  const ok = "{\"id\":\"ok\",\"done\":true}";

  for (const mode of ["optional", "required", "blank"] as const) {
    const tool = chatTool(chatProbe(mode), none);

    assert.deepEqual(tool.definition, { type: "function", function: { name: "chat_probe", description: "chat probe", parameters } });
    assert.equal(await runPure(tool.run("{\"id\":\"ok\"}")), ok, mode);
    assert.equal(await runPure(tool.run("{\"id\":\"no\"}")), "{\"status\":\"refused\",\"message\":\"No.\"}", mode);
    assert.equal(await runPure(tool.run("{\"id\":5}")), invalid, mode);
    await assert.rejects(runPure(tool.run("{\"id\":\"die\"}")), error => error === BOOM, mode);
  }

  assert.equal(await runPure(chatTool(chatProbe("optional"), none).run("null")), ok);
  assert.equal(await runPure(chatTool(chatProbe("optional"), none).run("not json")), ok);
  assert.equal(await runPure(chatTool(chatProbe("required"), none).run("null")), invalid);
  assert.equal(await runPure(chatTool(chatProbe("required"), none).run("not json")), invalid);
  assert.equal(await runPure(chatTool(chatProbe("blank"), none).run("  ")), ok);
  assert.equal(await runPure(chatTool(chatProbe("blank"), none).run("not json")), invalid);
});

test("a chat tool without arguments ignores them and throws the refusal of its own input", async () => {
  const tool = chatTool(chatProbe("none"), none);

  await assert.rejects(runPure(tool.run("{\"id\":\"ok\"}")), error => error instanceof InvalidInput && error.capability === "chat_probe");
});

test("the admin tool answers invalid arguments with its own text and gives each call its own services", async () => {
  const ids: string[] = [];

  const tool = adminTool(agentProbe, id => {
    ids.push(id);

    return none;
  }, "Invalid.");

  assert.deepEqual(tool.definition, toolDefinition(agentContract));
  assert.equal(await runPure(tool.run("{\"id\":\"ok\"}", { id: "call-1" })), "{\"id\":\"ok\",\"done\":true}");
  assert.equal(await runPure(tool.run("{\"id\":\"no\"}", { id: "call-2" })), "{\"status\":\"refused\",\"message\":\"No.\"}");
  assert.deepEqual(ids, ["call-1", "call-2"]);
  assert.equal(await runPure(tool.run("{\"id\":5}", { id: "call-3" })), "Invalid.");
  assert.equal(await runPure(tool.run("not json", { id: "call-4" })), "Invalid.");
  assert.deepEqual(ids, ["call-1", "call-2", "call-3"]);
  await runPure(tool.run("{\"id\":\"ok\"}"));
  assert.match(ids[3] ?? "", /^[0-9a-f-]{36}$/u);
  await assert.rejects(runPure(tool.run("{\"id\":\"die\"}", { id: "call-5" })), error => error === BOOM);
});

test("the planner tool rejects what it cannot read and reads the services of each call", async () => {
  let reads = 0;

  const tool = plannerTool(plannerProbe, () => {
    reads += 1;

    return none;
  });

  assert.deepEqual(tool.definition, { type: "function", function: { name: "planner_probe", description: "planner probe", parameters } });
  assert.equal(await runPure(tool.run("{\"id\":\"ok\"}")), "{\"id\":\"ok\",\"done\":true}");
  assert.equal(await runPure(tool.run("{\"id\":\"no\"}")), "{\"status\":\"refused\",\"message\":\"No.\"}");
  assert.equal(reads, 2);
  await assert.rejects(runPure(tool.run("not json")), SyntaxError);
  assert.equal(reads, 2);
  const message = await invalidMessage("{\"id\":5}");

  await assert.rejects(runPure(tool.run("{\"id\":5}")), error => Schema.isSchemaError(error) && error.message === message);
  await assert.rejects(runPure(tool.run("{\"id\":\"die\"}")), error => error === BOOM);
});

test("the projections agree on the same call of the same capability", async () => {
  const call = { id: "call-1" };

  for (const args of ["{\"id\":\"ok\"}", "{\"id\":\"no\"}"]) {
    const admin = await runPure(adminTool(agentProbe, () => none, "Invalid.").run(args, call));
    const planner = await runPure(plannerTool(plannerProbe, () => none).run(args));
    const chat = await runPure(chatTool(chatProbe("required"), none).run(args));

    assert.equal(chat, admin, args);
    assert.equal(planner, admin, args);
    assert.deepEqual(JSON.parse(await runPure(textTool(agentProbe, none, text).run(args))), { ...JSON.parse(admin), text: text(JSON.parse(admin)) }, args);
  }
});

test("the projection returns the answer or the refusal with its encoded form, and the invalid input as its failure", async () => {
  const reply = projection(agentProbe);

  assert.deepEqual(await runPure(reply({ id: "ok" }, none)), Result.succeed({ value: { id: "ok", done: true }, json: { id: "ok", done: true } }));
  assert.deepEqual(await runPure(reply({ id: "no" }, none)), Result.succeed({ value: { status: "refused", message: "No." }, json: { status: "refused", message: "No." } }));

  const invalid = await runPure(reply({ id: 5 }, none));

  assert.ok(Result.isFailure(invalid) && invalid.failure instanceof InvalidInput && invalid.failure.capability === "ah_price");
  await assert.rejects(runPure(reply({ id: "die" }, none)), error => error === BOOM);
});

test("the function definition names the contract and carries the parameters it is given", () => {
  assert.equal(toolDefinition(plannerProbeContract).function.parameters, parameters);
  assert.deepEqual(toolDefinition(plannerProbeContract), { type: "function", function: { name: "planner_probe", description: "planner probe", parameters } });
  assert.deepEqual(toolDefinition(agentContract).function.name, "ah_price");
});

test("a shorter reply schema cannot remove fields from an answer or a refusal", async () => {
  const contract = defineContract({
    ...plannerProbeContract,
    output: Schema.Union([required, Done]),
    failure: Schema.Union([Schema.Struct({ status: Refused.fields.status }), Refused]),
  });

  const reply = projection(implement(contract, ({ id }) => answer(id)));

  for (const id of ["ok", "no"]) {
    const result = await runPure(reply({ id }, none));

    assert.ok(Result.isSuccess(result));
    assert.deepEqual(result.success.json, result.success.value);
  }
});

test("the projection rejects undeclared fields in answers and refusals", async () => {
  const reply = projection(implement(plannerProbeContract, ({ id }) => id === "no"
    ? Effect.fail({ status: "refused" as const, message: "No.", extra: true })
    : Effect.succeed({ id, done: true, extra: true })));

  for (const id of ["ok", "no"]) {
    await assert.rejects(runPure(reply({ id }, none)), Schema.isSchemaError);
  }
});

test("parseArguments validates JSON while preserving each mode's error behavior", () => {
  assert.deepEqual(parseArguments("{\"a\":1}", "strict"), { a: 1 });
  assert.throws(() => parseArguments("not json", "strict"), SyntaxError);

  assert.deepEqual(parseArguments("{\"a\":1}", "plain"), { a: 1 });
  assert.equal(parseArguments("not json", "plain"), null);
  assert.throws(() => parseArguments("1e400", "strict"), SyntaxError);
  assert.equal(parseArguments("1e400", "plain"), null);

  assert.equal(parseArguments("{\"a\":1}", "ignore"), null);
  assert.equal(parseArguments("not json", "ignore"), null);

  assert.deepEqual(parseArguments("{\"a\":1}", "agent"), { a: 1 });
  assert.deepEqual(parseArguments("not json", "agent"), {});

  assert.deepEqual(parseArguments("{\"__proto__\":{\"a\":1},\"ok\":true}"), { ok: true });
  assert.equal(parseArguments("not json"), null);
});

test("wireTool validates both success and failure replies and rejects malformed failures", async () => {
  const contractTool = wireTool(
    plannerProbeContract,
    { output: Done, failure: Refused },
    raw => Effect.succeed(JSON.parse(raw)),
  );

  assert.equal(await runPure(contractTool.run("{\"id\":\"ok\",\"done\":true}")), "{\"id\":\"ok\",\"done\":true}");
  assert.equal(await runPure(contractTool.run("{\"status\":\"refused\",\"message\":\"No.\"}")), "{\"status\":\"refused\",\"message\":\"No.\"}");

  for (const malformed of [
    "{\"error\":123}",
    "{\"error\":\"denied\",\"extra\":true}",
    "{\"error\":null}",
    "{\"status\":\"refused\",\"message\":123}",
    "{\"status\":\"refused\",\"message\":\"No.\",\"extra\":true}",
  ]) {
    await assert.rejects(runPure(contractTool.run(malformed)), Schema.isSchemaError, malformed);
  }

  const refusalTool = wireTool(
    plannerProbeContract,
    { output: Done, failure: Refusal },
    raw => Effect.succeed(JSON.parse(raw)),
  );

  assert.equal(await runPure(refusalTool.run("{\"error\":\"Denied.\"}")), "{\"error\":\"Denied.\"}");

  for (const malformed of [
    "{\"error\":123}",
    "{\"error\":\"Denied.\",\"extra\":true}",
    "{\"error\":null}",
  ]) {
    await assert.rejects(runPure(refusalTool.run(malformed)), Schema.isSchemaError, malformed);
  }
});

test("time-off tool projections reject unknown failure fields while keeping retryable projection on file_my_time_off", async () => {
  const fileTool = projectAwayFileTool(input => Effect.succeed(JSON.parse(JSON.stringify(input))));
  const removeTool = projectAwayRemoveTool(input => Effect.succeed(JSON.parse(JSON.stringify(input))));

  assert.equal(await runPure(fileTool.run("{\"error\":\"Denied.\"}")), "{\"error\":\"Denied.\"}");
  assert.equal(await runPure(fileTool.run("{\"error\":\"Try again.\",\"retryable\":true}")), "{\"error\":\"Try again.\"}");
  assert.equal(await runPure(removeTool.run("{\"error\":\"Denied.\"}")), "{\"error\":\"Denied.\"}");

  for (const malformed of [
    "{\"error\":\"Denied.\",\"extra\":true}",
    "{\"error\":\"Denied.\",\"retryable\":false}",
    "{\"error\":123}",
  ]) {
    await assert.rejects(runPure(fileTool.run(malformed)), Schema.isSchemaError, `file ${malformed}`);
  }

  for (const malformed of [
    "{\"error\":\"Denied.\",\"extra\":true}",
    "{\"error\":123}",
  ]) {
    await assert.rejects(runPure(removeTool.run(malformed)), Schema.isSchemaError, `remove ${malformed}`);
  }
});
