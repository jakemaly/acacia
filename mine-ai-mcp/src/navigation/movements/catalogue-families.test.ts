import { MemoryWorld } from "../world/memory-world.js";
import { createMovementPolicy } from "./policy.js";
import assert from "node:assert/strict";
import test from "node:test";
import { WELL_FED, planningStart } from "../../test-support/navigation.js";
import { createMovementCatalogue } from "./catalogue.js";

const SOLID = { stateId: 1 } as const;
const AIR = { stateId: 0 } as const;
const COBBLESTONE = { itemType: 35, stateId: 14 } as const;

function world(east: readonly (readonly [number, typeof AIR | typeof SOLID])[]): MemoryWorld {
  const memory = new MemoryWorld();
  for (let x = -2; x <= 3; x += 1)
    for (let z = -2; z <= 2; z += 1) for (let y = 58; y <= 72; y += 1) memory.load({ x, y, z }, SOLID);
  memory.load({ x: 0, y: 64, z: 0 }, AIR);
  memory.load({ x: 0, y: 65, z: 0 }, AIR);
  memory.load({ x: 0, y: 66, z: 0 }, AIR);
  for (const [y, block] of east) memory.load({ x: 1, y, z: 0 }, block);
  return memory;
}

function offered(memory: MemoryWorld, scaffolds: number): string[] {
  const policy = createMovementPolicy(scaffolds > 0 ? { scaffold: COBBLESTONE } : {});
  return createMovementCatalogue()
    .generate(
      planningStart({ x: 0, y: 64, z: 0 }, scaffolds),
      { world: memory, policy, player: WELL_FED },
      { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {} },
    )
    .toArray()
    .filter((movement) => movement.step.to.x === 1)
    .map((movement) => {
      const places = movement.step.operations.some((operation) => operation.kind === "place");
      return `${movement.step.kind}${places ? "+place" : ""}@${movement.step.to.y}`;
    })
    .sort();
}

const TABLE = [
  {
    shape: "a floor level with the bot",
    east: [
      [64, AIR],
      [65, AIR],
    ],
    empty: ["drop@63", "sprint@64"],
    carrying: ["drop@63", "sprint@64", "step_up+place@65"],
  },
  {
    shape: "a tread one block up",
    east: [
      [65, AIR],
      [66, AIR],
    ],
    empty: ["drop@63", "sprint@64", "step_up@65"],
    carrying: ["drop@63", "sprint@64", "step_up@65"],
  },
  {
    shape: "a one-block step down",
    east: [
      [63, AIR],
      [64, AIR],
      [65, AIR],
    ],
    empty: ["drop@63"],
    carrying: ["drop@63", "step_up+place@65", "walk+place@64"],
  },
  {
    shape: "a three-block drop",
    east: [
      [61, AIR],
      [62, AIR],
      [63, AIR],
      [64, AIR],
      [65, AIR],
    ],
    empty: ["drop@61"],
    carrying: ["drop@61", "step_up+place@65", "walk+place@64"],
  },
  {
    shape: "solid rock",
    east: [],
    empty: ["drop@63", "sprint@64", "step_up@65"],
    carrying: ["drop@63", "sprint@64", "step_up@65"],
  },
] as const;

for (const row of TABLE) {
  test(`the catalogue offers the same families into ${row.shape} whether or not it carries scaffold`, () => {
    const memory = world(row.east);
    assert.deepEqual(offered(memory, 0), [...row.empty], "empty-handed");
    assert.deepEqual(offered(memory, 64), [...row.carrying], "carrying cobblestone");
  });
}
