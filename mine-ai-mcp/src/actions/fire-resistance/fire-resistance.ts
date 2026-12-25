import type { Bot, BotEvents } from "mineflayer";
import { Vec3 } from "vec3";
import { canAccessLiquid, createMovements, liquidAccessGoal, nearGoal, type NavigationRuntime } from "../../navigation/index.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { waitForSignal } from "../../utils/signals.js";
import { observedEyeHeight } from "../../world/block-visibility.js";
import { isLiquidSource } from "../../world/liquid.js";
import { useItemAt } from "../../world/procedures/item-use.js";
import { type InventoryItem } from "../../world/procedures/placement.js";
import { carriedCount } from "../../world/watchers/inventory-count.js";
import { defineAction, type ActionContext } from "../action.js";
import { equip } from "../equip/equip.js";
import {
  FIRE_RESISTANCE, FIRE_RESISTANCE_DESCRIPTION, fireResistanceCheckpointSchema, fireResistanceInputSchema,
  fireResistanceResultSchema, parseFireResistance, type FireResistanceCheckpoint, type FireResistanceRequest,
  type FireResistanceResult,
} from "./contract.js";

const WATER = 0;
const AWKWARD = 3;
const FIRE = 11;
const INGREDIENT = 3;
const FUEL = 4;
const STAND_REACH = 4.5;
const WINDOW_MS = 2_000;
const STAGE_MS = 32_000;

type Window = Awaited<ReturnType<Bot["openBlock"]>>;
type BrewRequest = Extract<FireResistanceRequest, { operation: "brew" }>;
interface StandProperties { brewTicks: number | null; fuelCharges: number | null }
type Stage = FireResistanceCheckpoint["phase"];

function potionId(item: InventoryItem | null | undefined): number | null {
  if (item?.name !== "potion") return null;
  const components: unknown = Reflect.get(item, "componentMap");
  if (!(components instanceof Map)) return null;
  const data = components.get("potion_contents")?.data;
  return Number.isInteger(data?.potionId) && data.customEffects?.length === 0 ? data.potionId : null;
}

const isWater = (item: InventoryItem) => potionId(item) === WATER;
const isFire = (item: InventoryItem) => potionId(item) === FIRE;
const fireCount = (bot: Bot) => carriedCount(bot, "potion", isFire);

async function fillWater(bot: Bot, navigation: NavigationRuntime, request: BrewRequest, missing: number, context: ActionContext) {
  const source = request.waterSource;
  if (!source || carriedCount(bot, "glass_bottle") < missing) {
    throw new Error(`[WATER_BOTTLES_MISSING] Need ${missing} more water bottle(s). Carry that many glass bottles and supply water_source.`);
  }
  const target = new Vec3(source.x, source.y, source.z);
  if (!isLiquidSource(bot, bot.blockAt(target), "water")) throw new Error("[WATER_SOURCE_MISSING] The named cell is not a loaded water source.");
  const accessible = () => bot.entity.onGround &&
    canAccessLiquid(navigation.world, bot.entity.position, source, "water", observedEyeHeight(bot.entity));
  if (!accessible()) {
    const route = await navigation.navigate({ movements: createMovements(bot), goal: liquidAccessGoal([source], "water"), signal: context.signal });
    context.signal?.throwIfAborted();
    if (route.status === "stopped" || !accessible()) throw new Error("[WATER_SOURCE_UNREACHABLE] No supported stance with a clear ray to the named water source.");
  }
  const waterBefore = carriedCount(bot, "potion", isWater);
  if (bot.inventory.emptySlotCount() < missing - Number(carriedCount(bot, "glass_bottle") === missing)) {
    throw new Error("[POTION_INVENTORY_FULL] Free a slot for each filled bottle before using the water source.");
  }
  while (carriedCount(bot, "potion", isWater) < waterBefore + missing) {
    const item = bot.inventory.items().find((stack) => stack.name === "glass_bottle");
    if (!item || !accessible()) throw new Error("[WATER_FILL_INTERRUPTED] The empty bottle or clear source stance is no longer available.");
    const fill = await useItemAt(bot, {
      item, lookAt: target.offset(0.5, 0.9, 0.5), signal: context.signal,
      expectedInventoryGain: { item: "potion", count: 1, matches: isWater },
    });
    if (fill.kind === "failed") throw new Error(`[WATER_FILL_UNCONFIRMED] ${fill.error}`);
  }
}

async function withStand<T>(bot: Bot, navigation: NavigationRuntime, request: BrewRequest, context: ActionContext,
  work: (window: Window, properties: StandProperties) => Promise<T>): Promise<T> {
  const stand = new Vec3(request.stand.x, request.stand.y, request.stand.z);
  const reachable = () => bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0).distanceTo(stand.offset(0.5, 0.5, 0.5)) <= STAND_REACH;
  if (!reachable()) {
    const route = await navigation.navigate({ movements: createMovements(bot), goal: nearGoal(request.stand, 3), signal: context.signal });
    context.signal?.throwIfAborted();
    if (route.status === "stopped" || !reachable()) throw new Error("[BREW_STAND_UNREACHABLE] Could not reach the named brewing stand.");
  }
  const block = bot.blockAt(stand);
  if (block?.name !== "brewing_stand") throw new Error("[BREW_STAND_MISSING] The named cell is not a loaded brewing stand.");
  const currentWindow = () => bot.currentWindow;
  if (currentWindow()) throw new Error("[BREW_WINDOW_BUSY] Another inventory window is already open.");

  let opened: Window | null = null;
  const properties = new Map<number, StandProperties>();
  const onOpen = (window: Window) => { opened = window; };
  const onProperty = (packet: { windowId: number; property: number; value: number }) => {
    const current = properties.get(packet.windowId) ?? { brewTicks: null, fuelCharges: null };
    if (packet.property === 0) current.brewTicks = packet.value;
    if (packet.property === 1) current.fuelCharges = packet.value;
    properties.set(packet.windowId, current);
  };
  bot.on("windowOpen", onOpen);
  bot._client.on("craft_progress_bar", onProperty);
  try {
    const ready = waitForSignal<Window>(() => opened, bot, "windowOpen", { timeoutMs: WINDOW_MS, context });
    await bot.activateBlock(block);
    const window = await ready;
    context.signal?.throwIfAborted();
    if (!window || currentWindow() !== window || window.type !== "minecraft:brewing_stand") {
      throw new Error("[BREW_WINDOW_UNCONFIRMED] The server did not open the named brewing stand window.");
    }
    const supplied = await waitForSignal(() => {
      const latest = properties.get(window.id);
      return latest?.brewTicks != null && latest.fuelCharges != null ? latest : null;
    }, bot._client, "craft_progress_bar", { timeoutMs: WINDOW_MS, context });
    context.signal?.throwIfAborted();
    if (!supplied) throw new Error("[BREW_PROPERTIES_UNCONFIRMED] The server did not report this stand's brew and fuel properties.");
    return await work(window, supplied);
  } finally {
    bot.off("windowOpen", onOpen);
    bot._client.off("craft_progress_bar", onProperty);
    if (bot.currentWindow) await bot.closeWindow(bot.currentWindow);
  }
}

function inspectBatch(window: Window, count: number, adopted: boolean) {
  const bottles = window.slots.slice(0, INGREDIENT).filter((item) => item !== null);
  const stage = bottles.length ? potionId(bottles[0]) : WATER;
  const ingredient = window.slots[INGREDIENT];
  const fuel = window.slots[FUEL];
  if (!adopted && (bottles.length || ingredient || fuel)) {
    throw new Error("[BREW_STAND_OCCUPIED] Use an empty stand. Pass resume=true only to continue your own compatible batch.");
  }
  if (bottles.length > count || bottles.some((item) => item.count !== 1 || potionId(item) !== stage) ||
      (stage !== WATER && stage !== AWKWARD && stage !== FIRE) || (fuel && (fuel.name !== "blaze_powder" || fuel.count !== 1)) ||
      (ingredient && (ingredient.count !== 1 || bottles.length !== count ||
        !((stage === WATER && ingredient.name === "nether_wart") || (stage === AWKWARD && ingredient.name === "magma_cream")))) ||
      ((stage === AWKWARD || stage === FIRE) && bottles.length !== count)) {
    throw new Error("[BREW_BATCH_AMBIGUOUS] The stand has mixed, foreign, or unexpected slots for this batch. No further supplies were used.");
  }
  return { bottles: bottles.length, stage, ingredient };
}

async function insertOne(bot: Bot, window: Window, slot: number, matches: (item: InventoryItem) => boolean, context: ActionContext) {
  context.signal?.throwIfAborted();
  const item = window.items().find(matches);
  const destination = () => window.slots[slot];
  if (!item || bot.currentWindow !== window || window.selectedItem || destination()) {
    throw new Error("[BREW_TRANSFER_REFUSED] The required source or empty destination slot was not observed.");
  }
  const sourceSlot = item.slot;
  const button = item.count === 1 ? 0 : 1;
  try {
    await bot.clickWindow(sourceSlot, 0, 0);
    context.signal?.throwIfAborted();
    await bot.clickWindow(slot, button, 0);
  } finally {
    if (window.selectedItem && bot.currentWindow === window) await bot.clickWindow(sourceSlot, 0, 0);
  }
  const received = destination();
  if (window.selectedItem || !received || received.count !== 1 || !matches(received)) {
    throw new Error("[BREW_TRANSFER_UNCONFIRMED] The exact transferred stack was not observed in the destination slot.");
  }
}

function reconcileVerifiedPotions(bot: Bot, window: Window) {
  const offset = window.inventoryStart - bot.inventory.inventoryStart;
  for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
    const observed = window.slots[slot];
    const localSlot = slot - offset;
    const local = bot.inventory.slots[localSlot];
    if (observed && isFire(observed) && local?.name === "potion" && local.count === observed.count && !isFire(local)) {
      const copy = Object.assign(Object.create(Object.getPrototypeOf(observed)), observed) as InventoryItem;
      bot.inventory.updateSlot(localSlot, copy);
    }
  }
}

async function brewStage(bot: Bot, window: Window, properties: StandProperties, count: number,
  ingredient: string, result: number, context: ActionContext) {
  context.signal?.throwIfAborted();
  if (properties.brewTicks === 0 && properties.fuelCharges === 0 && !window.slots[FUEL]) {
    await insertOne(bot, window, FUEL, (item) => item.name === "blaze_powder", context);
  }
  if (!window.slots[INGREDIENT]) {
    await insertOne(bot, window, INGREDIENT, (item) => item.name === ingredient, context);
  }
  const transformed = await waitForSignal(() => {
    if (bot.currentWindow !== window) return "closed";
    if (properties.brewTicks !== 0 || window.slots[INGREDIENT]) return null;
    return window.slots.slice(0, INGREDIENT).filter((item) => potionId(item) === result).length === count ? "done" : null;
  }, [window, bot._client, bot], ["updateSlot", "craft_progress_bar", "windowClose"], { timeoutMs: STAGE_MS, context });
  context.signal?.throwIfAborted();
  if (transformed !== "done") throw new Error(`[BREW_STAGE_UNCONFIRMED] The server did not confirm the ${ingredient} stage. Inspect or resume the exact stand.`);
}

async function drink(bot: Bot, context: ActionContext) {
  const item = bot.inventory.items().find(isFire);
  const before = fireCount(bot);
  const effectId = bot.registry.effectsByName.FireResistance?.id;
  if (!item || effectId === undefined) throw new Error("[FIRE_RESISTANCE_MISSING] No carried standard Fire Resistance potion was observed.");
  if (bot.entity.effects[effectId]) throw new Error("[FIRE_RESISTANCE_ACTIVE] Fire Resistance is already in effect.");
  if (potionId(bot.heldItem) !== FIRE) {
    const equipped = await equip(bot, { items: [{ itemName: "potion", sourceSlot: item.slot, destination: "hand" }] }, { signal: context.signal });
    if (equipped.status !== "succeeded") throw new Error(`[FIRE_RESISTANCE_EQUIP_UNCONFIRMED] ${equipped.equip.equipped[0]?.error ?? equipped.error}`);
  }
  context.signal?.throwIfAborted();
  if (!bot.heldItem || !isFire(bot.heldItem)) throw new Error("[FIRE_RESISTANCE_EQUIP_UNCONFIRMED] The held item is not the selected potion.");

  let effectTicks: number | null = null;
  const observeEffect: BotEvents["entityEffect"] = (entity, effect) => {
    if (entity.id === bot.entity.id && effect.id === effectId && effect.amplifier === 0 && effect.duration > 0) effectTicks = effect.duration;
  };
  bot.on("entityEffect", observeEffect);
  try {
    const observed = waitForSignal(() => fireCount(bot) === before - 1 ? effectTicks : null,
      [bot, bot.inventory], ["entityEffect", "updateSlot"], { timeoutMs: WINDOW_MS + 1_000, context });
    const consumed = await Promise.race([bot.consume().then(() => observed), observed]);
    context.signal?.throwIfAborted();
    if (consumed === null) throw new Error("[FIRE_RESISTANCE_DRINK_UNCONFIRMED] No matching potion debit and own effect were observed.");
    return consumed;
  } finally {
    bot.off("entityEffect", observeEffect);
    if (bot.usingHeldItem) bot.deactivateItem();
  }
}

export function createFireResistanceAction(bot: Bot, navigation: NavigationRuntime) {
  return defineAction({
    name: FIRE_RESISTANCE, description: FIRE_RESISTANCE_DESCRIPTION, inputSchema: fireResistanceInputSchema,
    resultSchema: fireResistanceResultSchema, checkpointSchema: fireResistanceCheckpointSchema, parse: parseFireResistance,
    execution: { kind: "resumable_task", prepare: () => prepareBotForMovement(bot, navigation) },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    begin(request, _lifetime, observe) {
      const before = fireCount(bot);
      let adopted = request.operation === "brew" && request.resume;
      let effectTicks: number | null = null;
      let verifiedBrew = false;
      let checkingRetrieval = false;
      let window: Window | null = null;
      let properties: StandProperties | null = null;
      let phase: Stage = request.operation === "brew" ? "opening_stand" : "drinking";
      const result = (error?: string): FireResistanceResult => ({
        ...(error ? { status: "failed" as const, error } : { status: "succeeded" as const }),
        fireResistance: { operation: request.operation, stand: request.operation === "brew" ? request.stand : null,
          carriedBefore: before, carriedAfter: fireCount(bot), effectTicks },
      });
      observe(() => ({ baseline: { carried: before }, checkpoint: {
        phase, ingredient: window?.slots[INGREDIENT]?.name ?? null,
        brewTicks: properties?.brewTicks ?? null, fuelCharges: properties?.fuelCharges ?? null, carried: fireCount(bot),
      }, completion: { kind: "event", observed: phase === "confirmed", owes: "Verify the typed potion in inventory or the bot's actual Fire Resistance effect." } }));
      return async (context) => {
        try {
          if (bot.version !== "1.21.4") return result("[FIRE_RESISTANCE_VERSION] This recipe is verified only for stock Java 1.21.4.");
          if (request.operation === "drink") {
            if (fireCount(bot) !== before) throw new Error("[FIRE_RESISTANCE_DRINK_INTERRUPTED] The carried potion count changed; no further potion was used.");
            effectTicks = await drink(bot, context);
          } else {
            while (!verifiedBrew) {
              phase = "opening_stand";
              const missingWater = await withStand(bot, navigation, request, context, async (current, supplied) => {
                window = current;
                properties = supplied;
                const carried = current.items().filter(isFire).length;
                const remaining = request.count - (carried - before);
                const batch = inspectBatch(current, remaining, adopted);
                if (remaining === 0 && batch.bottles === 0 && adopted) {
                  reconcileVerifiedPotions(bot, current);
                  verifiedBrew = true;
                  return 0;
                }
                if (checkingRetrieval) {
                  throw new Error("[BREW_RETRIEVAL_UNCONFIRMED] The server did not confirm retrieval of all finished potions.");
                }
                const has = (name: string) => current.items().some((item) => item.name === name);
                if ((batch.stage === WATER && batch.ingredient?.name !== "nether_wart" && !has("nether_wart")) ||
                    (batch.stage !== FIRE && batch.ingredient?.name !== "magma_cream" && !has("magma_cream"))) {
                  throw new Error("[BREW_INGREDIENTS_MISSING] The recipe needs one nether wart and one magma cream for the remaining stages.");
                }
                if (batch.stage !== FIRE && supplied.brewTicks === 0 && supplied.fuelCharges === 0 && !current.slots[FUEL] && !has("blaze_powder")) {
                  throw new Error("[BREW_FUEL_MISSING] No brewing fuel charge or carried blaze powder was observed.");
                }
                const waterNeeded = remaining - batch.bottles - current.items().filter(isWater).length;
                if (batch.stage === WATER && waterNeeded > 0) return waterNeeded;
                adopted = true;
                if (batch.stage === WATER) {
                  for (let slot = 0; slot < INGREDIENT && current.slots.slice(0, INGREDIENT).filter(Boolean).length < remaining; slot++) {
                    if (!current.slots[slot]) await insertOne(bot, current, slot, isWater, context);
                  }
                  phase = "brewing_awkward";
                  await brewStage(bot, current, supplied, remaining, "nether_wart", AWKWARD, context);
                }
                if (batch.stage !== FIRE) {
                  phase = "brewing_fire_resistance";
                  await brewStage(bot, current, supplied, remaining, "magma_cream", FIRE, context);
                }
                phase = "retrieving";
                if (current.inventoryEnd - current.inventoryStart - current.items().length < remaining) {
                  throw new Error("[POTION_INVENTORY_FULL] Free one inventory slot for each finished potion before retrieving.");
                }
                for (let slot = 0; slot < INGREDIENT; slot++) {
                  context.signal?.throwIfAborted();
                  if (potionId(current.slots[slot]) === FIRE && bot.currentWindow === current) await bot.putAway(slot);
                }
                checkingRetrieval = true;
                return 0;
              });
              window = null;
              properties = null;
              if (missingWater > 0) {
                phase = "filling";
                await fillWater(bot, navigation, request, missingWater, context);
              }
            }
            if (fireCount(bot) !== before + request.count) {
              throw new Error("[BREW_RETRIEVAL_UNCONFIRMED] The requested typed potions were not confirmed in the player inventory after closing the stand.");
            }
          }
          phase = "confirmed";
          return result();
        } catch (cause) {
          context.signal?.throwIfAborted();
          return result(cause instanceof Error ? cause.message : String(cause));
        } finally {
          window = null;
          properties = null;
        }
      };
    },
    formatResult(result) {
      const receipt = result.fireResistance;
      if (result.status !== "succeeded") return `${result.error}\nStandard Fire Resistance potions carried: ${receipt.carriedAfter}.`;
      return receipt.operation === "drink" ? `Drank one Fire Resistance potion. Java reported Fire Resistance for ${receipt.effectTicks} ticks.`
        : `Verified ${receipt.carriedAfter - receipt.carriedBefore} new standard Fire Resistance potion(s) in inventory.`;
    },
  });
}
