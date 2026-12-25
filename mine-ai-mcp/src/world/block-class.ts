import type { Bot } from "mineflayer";
import prismarineBlock from "prismarine-block";

type BotBlock = NonNullable<ReturnType<Bot["blockAt"]>>;

export type BlockClass = {
  fromStateId(stateId: number, biomeId: number): BotBlock;
  fromProperties(
    typeId: number,
    properties: Readonly<Record<string, string | number>>,
    biomeId: number,
  ): BotBlock;
};

const blockClasses = new WeakMap<Bot["registry"], BlockClass>();

export function blockClass(bot: Pick<Bot, "registry">): BlockClass {
  let Block = blockClasses.get(bot.registry);
  if (!Block) {
    Block = prismarineBlock(bot.registry);
    blockClasses.set(bot.registry, Block);
  }
  return Block;
}
