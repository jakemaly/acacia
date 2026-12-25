import type { Bot, BotEvents } from "mineflayer";

const EXPIRY_MARGIN_MS = 10_000;
const observed = new WeakMap<Bot, { entity: Bot["entity"]; effect: unknown; until: number }>();

export function trackFireResistance(bot: Bot): Disposable {
  const effectId = bot.registry.effectsByName?.FireResistance?.id;
  const applied: BotEvents["entityEffect"] = (entity, effect) => {
    if (effectId === undefined || entity !== bot.entity || effect.id !== effectId) return;
    observed.delete(bot);
    if (Number.isSafeInteger(effect.duration) && effect.duration > 0) {
      observed.set(bot, { entity, effect, until: performance.now() + effect.duration * 50 - EXPIRY_MARGIN_MS });
    }
  };
  const ended: BotEvents["entityEffectEnd"] = (entity, effect) => {
    if (entity === bot.entity && effect.id === effectId) observed.delete(bot);
  };
  const reset = () => { observed.delete(bot); };
  bot.on("entityEffect", applied);
  bot.on("entityEffectEnd", ended);
  bot.on("respawn", reset);
  return { [Symbol.dispose]() {
    bot.off("entityEffect", applied);
    bot.off("entityEffectEnd", ended);
    bot.off("respawn", reset);
    observed.delete(bot);
  } };
}

export function hasReliableFireResistance(bot: Bot): boolean {
  const state = observed.get(bot);
  const id = bot.registry.effectsByName?.FireResistance?.id;
  return state !== undefined && id !== undefined && bot.entity === state.entity &&
    bot.entity.effects?.[id] === state.effect && performance.now() < state.until;
}
