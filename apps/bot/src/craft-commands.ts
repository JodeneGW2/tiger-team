import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { commandReply, integerOption, stringOption, type CommandInput } from "./command-context.ts";
import { decideWorkOrder, WORK_ORDER_REFUSAL_TEXT } from "./capabilities/work-orders.ts";
import { D1Failed } from "./stores/d1.ts";
import {
  WorkOrderStore,
  workOrderCreateSchema,
  type CreateWorkOrderResult,
  type WorkOrderView,
} from "./stores/work-order-store.ts";
import { workOrderRecipeRef, type WorkOrderMaterials } from "./stores/work-order-policy.ts";

const decodeWorkOrderCreate = Schema.decodeUnknownOption(workOrderCreateSchema, { onExcessProperty: "error" });

export const CRAFT_ORDER_REFUSAL = WORK_ORDER_REFUSAL_TEXT.not_a_member.member;

const MATERIALS_TEXT: Readonly<Record<WorkOrderMaterials, string>> = {
  have: "you have all the materials",
  partial: "you have some of the materials",
  none: "you have no materials",
};

export function workOrderLine(order: WorkOrderView): string {
  return `${order.quantity} x ${order.recipe_name} (${order.profession})`;
}

function orderReply(result: CreateWorkOrderResult): string {
  const decision = decideWorkOrder(result);

  if (decision.kind === "refused") return WORK_ORDER_REFUSAL_TEXT[decision.reason].member;

  if (decision.kind === "ambiguous") {
    return decision.candidates.length === 0
      ? "That order could not be started. Nothing was started."
      : `More than one recipe matches. Start the order again with one of these: ${decision.candidates.map(recipe => `\`${workOrderRecipeRef(recipe)}\``).join(", ")}.`;
  }

  const { order, outcome } = decision;
  const head = outcome === "created" ? `Work order started: ${workOrderLine(order)}.` : `That work order was already started: ${workOrderLine(order)}.`;
  const aim = order.target_member_id === null ? "Any crafter can claim it." : `Only <@${order.target_member_id}> can claim it.`;
  const tail = outcome === "created" ? `You said ${MATERIALS_TEXT[order.materials]}. ${aim} Trade and mail stay in the game.` : `It is ${order.state}.`;

  return `${head} ${tail} Order id: \`${order.id}\``;
}

export function handleCraftCommand(input: CommandInput, now: string): Effect.Effect<Response | null, D1Failed, WorkOrderStore> {
  if (input.name !== "craft" || input.path[1] !== "order") return Effect.succeed(null);

  const parsed = decodeWorkOrderCreate({
    request_key: input.id,
    recipe: stringOption(input, "recipe"),
    materials: stringOption(input, "materials"),
    quantity: integerOption(input, "quantity"),
    target_member_id: stringOption(input, "crafter"),
    note: stringOption(input, "note"),
  });

  if (Option.isNone(parsed)) return Effect.succeed(commandReply("Check the recipe, quantity, materials, and note. Nothing was started."));
  const order = parsed.value;

  return Effect.flatMap(WorkOrderStore, store => store.create({
    source: "discord",
    key: order.request_key,
    requesterId: input.actorId,
    recipe: order.recipe,
    quantity: order.quantity,
    materials: order.materials,
    targetMemberId: order.target_member_id,
    note: order.note,
    now,
  })).pipe(
    Effect.map(result => commandReply(orderReply(result))),
  );
}
