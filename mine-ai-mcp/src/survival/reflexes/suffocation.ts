import type { Bot } from "mineflayer";
import { observedEyeHeight } from "../../world/block-visibility.js";
import { damageSourceName } from "../../world/watchers/damage-registry.js";
import type { ReflexDriver } from "../control/driver.js";

export function attachSuffocationReflex(bot: Bot, driver: ReflexDriver): AsyncDisposable {
  let lastDamageAt = 0;
  const damaged = (packet: { entityId?: number; sourceTypeId?: number }) => {
    if (packet.entityId === bot.entity.id && typeof packet.sourceTypeId === "number" &&
        damageSourceName(bot, packet.sourceTypeId) === "minecraft:in_wall") lastDamageAt = Date.now();
  };
  const reset = () => { lastDamageAt = 0; };
  bot._client.on("damage_event", damaged);
  bot.on("game", reset);
  bot.on("death", reset);
  const headBlock = () => bot.blockAt(bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0));
  const registration = driver.register({
    name: "suffocation_reflex",
    sense: () => {
      const block = headBlock();
      if (Date.now() - lastDamageAt > 2000 || !block || block.boundingBox === "empty") return null;
      return { kind: "observed", danger: { cell: block.position.clone() },
        evidence: { block: block.name, cell: { x: block.position.x, y: block.position.y, z: block.position.z } } };
    },
    decide: ({ cell }) => ({ kind: "respond", response: cell, name: "escape_suffocation",
      reason: "Java reported suffocation inside the observed head block." }),
    facts: (cell) => ({ capability: "suffocation", response: "escape_suffocation", scope: `cell:${cell}`,
      permissions: () => null, facts: () => ({ state: bot.blockAt(cell)?.stateId ?? null,
        items: bot.inventory.items().map(item => ({ name: item.name, count: item.count })) }) }),
    act: async (cell, signal) => {
      const block = bot.blockAt(cell);
      if (!block || block.boundingBox === "empty") return { kind: "clear" as const };
      if (!bot.canDigBlock(block)) return { kind: "blocked" as const };
      const pick = bot.inventory.items().find(item => /^(netherite|diamond|iron|stone|wooden|golden)_pickaxe$/.test(item.name));
      if (pick) await bot.equip(pick, "hand");
      signal.throwIfAborted();
      const cancel = () => bot.stopDigging();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await bot.dig(block, "ignore");
        signal.throwIfAborted();
        return { kind: bot.blockAt(cell)?.boundingBox === "empty" ? "clear" as const : "blocked" as const };
      } catch {
        signal.throwIfAborted();
        return { kind: "blocked" as const };
      } finally { signal.removeEventListener("abort", cancel); }
    },
    continuation: outcome => outcome.kind === "clear" ? { kind: "resume" } :
      { kind: "return", reason: "The suffocating head block could not be cleared." },
    failure: outcome => outcome.kind === "blocked" ? { kind: "blocked", why: "The suffocating head block could not be cleared." } : null,
    describe: outcome => outcome,
  });
  return { async [Symbol.asyncDispose]() {
    bot._client.off("damage_event", damaged);
    bot.off("game", reset);
    bot.off("death", reset);
    await registration[Symbol.asyncDispose]();
  } };
}
