import { z } from "zod";
import type { Bot, Villager, VillagerTrade } from "mineflayer";
import { createMovements, nearEntityGoal, type NavigationRuntime } from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { defineAction, actionResultSchema, type ActionContext } from "../action.js";
import { registryNameSchema } from "../registry-name.js";

export const TRADE_VILLAGER = "trade_villager" as const;
export const TRADE_VILLAGER_DESCRIPTION = "Inspect current offers from a loaded villager, or execute an exact inspected single-input stackable offer. Trade names, quantities and index must match the current merchant window; count is the number of exchanges. Changed, disabled, multi-input or component-bearing offers are refused. Each exchange is verified against inventory before another is attempted. An interrupted exchange has an unknown outcome: inspect inventory and offers before retrying.";
export const tradeVillagerInputSchema = z.strictObject({
  villager_id: z.number().int().nonnegative().describe("Entity ID of the loaded villager to approach."),
  operation: z.enum(["inspect", "trade"]),
  offer_index: z.number().int().nonnegative().optional().describe("Zero-based index from the current inspected offers; required for trade."),
  input_item: registryNameSchema.optional().describe("Exact first input item from the inspected offer; required for trade."),
  input_count: z.number().int().positive().optional().describe("Current effective input price for one exchange; required for trade."),
  output_item: registryNameSchema.optional().describe("Exact output item from the inspected offer; required for trade."),
  output_count: z.number().int().positive().optional().describe("Output quantity for one exchange; required for trade."),
  count: z.number().int().min(1).max(16).default(1).describe("Maximum exchanges, not the number of output items."),
});
type Request = z.output<typeof tradeVillagerInputSchema>;
const offerSchema = z.strictObject({ index: z.number().int(), inputItem: z.string(), inputCount: z.number().int(),
  outputItem: z.string(), outputCount: z.number().int(), remaining: z.number().int(), disabled: z.boolean(), supported: z.boolean(), reason: z.string().nullable() });
const evidenceSchema = z.strictObject({ villagerId: z.number().int(), offers: z.array(offerSchema),
  requested: z.number().int(), completed: z.number().int(), inputBefore: z.number().int().nullable(),
  inputAfter: z.number().int().nullable(), outputBefore: z.number().int().nullable(), outputAfter: z.number().int().nullable() });
export const tradeVillagerResultSchema = actionResultSchema({ trade: evidenceSchema });
const checkpointSchema = z.strictObject({ phase: z.enum(["approaching", "inspecting", "trading"]),
  villagerId: z.number().int(), requested: z.number().int(), completed: z.number().int(), exchangeInFlight: z.boolean() });
type Result = z.output<typeof tradeVillagerResultSchema>;

function ordinary(item: VillagerTrade["inputItem1"]): boolean {
  const extra = item as typeof item & { components?: unknown[]; removedComponents?: unknown[] };
  return !!item && item.stackSize > 1 && !item.nbt && !(extra.components?.length) && !(extra.removedComponents?.length) && !item.metadata;
}

function offerView(offer: VillagerTrade, index: number) {
  const remaining = Math.max(0, offer.maximumNbTradeUses - offer.nbTradeUses);
  const reason = offer.hasItem2 || offer.inputItem2 ? "Requires a second input." :
    !ordinary(offer.inputItem1) || !ordinary(offer.outputItem) ? "Requires a non-stackable or component-bearing item." : null;
  return { index, inputItem: offer.inputItem1.name, inputCount: offer.realPrice ?? offer.inputItem1.count,
    outputItem: offer.outputItem.name, outputCount: offer.outputItem.count, remaining, disabled: offer.tradeDisabled,
    supported: reason === null, reason };
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined, late?: (value: T) => void): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) { void promise.then(value => late?.(value), () => {}); signal.throwIfAborted(); }
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(value => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) late?.(value); else resolve(value);
    }, cause => { signal.removeEventListener("abort", abort); reject(cause); });
  });
}

export async function tradeVillager(bot: Bot, navigation: NavigationRuntime, request: Request, context: ActionContext): Promise<Result> {
  const trade: Result["trade"] = { villagerId: request.villager_id, offers: [], requested: request.operation === "trade" ? request.count : 0,
    completed: 0, inputBefore: null, inputAfter: null, outputBefore: null, outputAfter: null };
  const failed = (error: string): Result => ({ status: trade.completed ? "partial" : "failed", error, trade });
  let window: Villager | undefined;
  let sent = false;
  let phase: "approaching" | "inspecting" | "trading" = "approaching";
  const inventory = () => window ? window.slots.slice(window.inventoryStart, window.inventoryEnd).filter(item => item !== null)
    : bot.inventory.items();
  const count = (name: string) => inventory().reduce((total, item) => total + (item.name === name ? item.count : 0), 0);
  context.observeProgress?.(() => ({ baseline: { villagerId: request.villager_id },
    checkpoint: { phase, villagerId: request.villager_id, requested: trade.requested, completed: trade.completed, exchangeInFlight: sent },
    completion: { kind: "event", observed: request.operation === "trade" && trade.completed === trade.requested,
      owes: "Inspect live offers or verify each requested exchange by inventory changes." },
  }));
  const close = (merchant: Villager) => { try { void Promise.resolve(merchant.close()).catch(() => {}); } catch {} };
  try {
    context.signal?.throwIfAborted();
    if (request.operation === "trade" && (request.offer_index === undefined || request.input_item === undefined ||
      request.input_count === undefined || request.output_item === undefined || request.output_count === undefined))
      return failed("Trade requires offer_index, input_item, input_count, output_item and output_count from inspection.");
    if (request.operation === "trade" && request.input_item === request.output_item)
      return failed("Input and output must be distinct items so inventory changes can be verified.");
    const getTarget = () => {
      const entity = bot.entities[request.villager_id];
      if (!entity?.isValid || entity.name !== "villager") throw new Error(`Villager #${request.villager_id} is not loaded and valid.`);
      return entity;
    };
    let target = getTarget();
    if (target.position.distanceTo(bot.entity.position) > 3) {
      const route = await navigation.navigate({ movements: createMovements(bot), goal: nearEntityGoal({ id: target.id }, 3), signal: context.signal });
      context.signal?.throwIfAborted();
      target = getTarget();
      if (target.position.distanceTo(bot.entity.position) > 3)
        return failed(`Villager is out of reach: ${route.status === "stopped" ? route.reason : "approach did not arrive"}.`);
    }
    phase = "inspecting";
    window = await abortable(bot.openVillager(target), context.signal, close);
    context.signal?.throwIfAborted();
    trade.offers = window.trades.map(offerView);
    if (request.operation === "inspect") return { status: "succeeded", trade };
    const selected = trade.offers[request.offer_index!];
    if (!selected || !selected.supported || selected.inputItem !== request.input_item || selected.inputCount !== request.input_count ||
      selected.outputItem !== request.output_item || selected.outputCount !== request.output_count)
      return failed("The requested offer is missing, unsupported or changed; inspect current offers before trading.");
    trade.inputBefore = count(request.input_item!);
    trade.outputBefore = count(request.output_item!);
    phase = "trading";
    for (let i = 0; i < request.count; i++) {
      context.signal?.throwIfAborted();
      const live = window.trades[request.offer_index!];
      const offer = live && offerView(live, request.offer_index!);
      if (!offer || !offer.supported || offer.inputItem !== request.input_item || offer.inputCount !== request.input_count ||
        offer.outputItem !== request.output_item || offer.outputCount !== request.output_count || live.tradeDisabled || offer.remaining < 1)
        return failed("The selected offer changed or is exhausted; inspect before trading again.");
      const beforeInput = count(request.input_item!);
      const beforeOutput = count(request.output_item!);
      if (beforeInput < request.input_count!) return failed("Not enough input items for the next exchange.");
      const freeSlots = window.slots.slice(window.inventoryStart, window.inventoryEnd).filter(item => item === null).length;
      const free = freeSlots * live.outputItem.stackSize + inventory()
        .filter(item => item.name === request.output_item && ordinary(item))
        .reduce((sum, item) => sum + Math.max(0, item.stackSize - item.count), 0);
      if (free < request.output_count!) return failed("Inventory has insufficient room for the next output.");
      sent = true;
      await abortable(bot.trade(window, request.offer_index!, 1), context.signal);
      trade.inputAfter = count(request.input_item!);
      trade.outputAfter = count(request.output_item!);
      if (trade.inputAfter !== beforeInput - request.input_count! || trade.outputAfter !== beforeOutput + request.output_count!)
        return failed("Exchange outcome was not confirmed by exact inventory changes; inspect before retrying.");
      trade.completed++;
      sent = false;
    }
    return { status: "succeeded", trade };
  } catch (cause) {
    if (context.signal?.aborted) throw cause;
    return failed(`${sent ? "Exchange outcome is unknown; inspect inventory before retrying. " : ""}${cause instanceof Error ? cause.message : String(cause)}`);
  } finally { if (window) close(window); }
}

export function createTradeVillagerAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({ name: TRADE_VILLAGER, description: TRADE_VILLAGER_DESCRIPTION,
    inputSchema: tradeVillagerInputSchema, resultSchema: tradeVillagerResultSchema, checkpointSchema,
    parse: input => tradeVillagerInputSchema.parse(input),
    formatResult: result => `${result.status}: ${JSON.stringify(result.trade)}${"error" in result ? `\n${result.error}` : ""}`,
    execution: { kind: "task", prepare: () => prepareBotForMovement(bot, navigation) },
    annotations: { destructiveHint: true, idempotentHint: false },
    execute: (request, context) => tradeVillager(bot, navigation, request, context),
  });
}
