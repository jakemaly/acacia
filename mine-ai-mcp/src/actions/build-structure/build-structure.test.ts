import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { setNavigationPolicyProvider } from "../../navigation/mineflayer/navigation-policy.js";
import { DEFAULT_NAVIGATION_POLICY } from "../../navigation/policy.js";
import { structureWorld } from "../../test-support/structure-world.js";
import { parseBuildStructureRequest, portalFrameCells, type StructureCell } from "./contract.js";
import { formatBuildStructureResult, buildStructure, createBuildStructureAction } from "./build-structure.js";

function cells(list: [number, number, number][], blockName = "cobblestone"): StructureCell[] {
  return list.map(([x, y, z]) => ({ x, y, z, blockName }));
}

test("the portal preset uses ten obsidian, four corner supports and six interior air cells, and conflicting cells are refused", () => {
  const frame = portalFrameCells({ x: 5, y: 64, z: 0, axis: "x" });
  assert.equal(frame.length, 20);
  assert.equal(frame.filter((cell) => cell.blockName === "obsidian").length, 10);
  assert.equal(frame.filter((cell) => cell.blockName === "cobblestone").length, 4);
  const interior = frame.filter((cell) => cell.blockName === "air");
  assert.equal(interior.length, 6);
  assert.ok(interior.every((cell) => (cell.x === 5 || cell.x === 6) && cell.y >= 64 && cell.y <= 66 && cell.z === 0));
  assert.ok(
    frame.some((cell) => cell.x === 4 && cell.y === 63 && cell.z === 0 && cell.blockName === "cobblestone"),
    "bottom-left corner",
  );
  assert.ok(
    frame.some((cell) => cell.x === 7 && cell.y === 67 && cell.z === 0 && cell.blockName === "cobblestone"),
    "top-right corner",
  );
  assert.ok(
    !frame.some((cell) => cell.x === 5 && cell.y === 64 && cell.blockName === "obsidian"),
    "the interior is not frame",
  );

  const parsed = parseBuildStructureRequest({ portal_frame: { x: 5, y: 64, z: 0 } });
  assert.equal(parsed.cells.length, 20);
  assert.deepEqual(parsed.cells, frame);
  const rotated = parseBuildStructureRequest({
    portal_frame: { x: 0, y: 64, z: 5, axis: "z" },
  });
  assert.deepEqual(
    rotated.cells,
    frame.map((cell) => ({
      ...cell,
      x: cell.z,
      z: cell.x,
    })),
  );
  assert.throws(
    () =>
      parseBuildStructureRequest({
        blocks: [
          { x: 1, y: 64, z: 1, block_name: "stone" },
          { x: 1, y: 64, z: 1, block_name: "dirt" },
        ],
      }),
    /both stone and dirt/,
  );
  assert.throws(() => parseBuildStructureRequest({}), /needs blocks/);
  assert.throws(() => parseBuildStructureRequest({
    portal_frame: { x: 5, y: 64, z: 0, corner_block: "obsidian" },
  }), /corner_block/);
  const custom = frame.map(({ x, y, z, blockName }) => ({
    x, y, z, block_name: blockName === "cobblestone" ? "obsidian" : blockName,
  }));
  assert.equal(parseBuildStructureRequest({ blocks: custom }).cells.filter(cell => cell.blockName === "obsidian").length, 14);
  const withExactCorner = parseBuildStructureRequest({
    portal_frame: { x: 5, y: 64, z: 0 },
    blocks: [{ x: 4, y: 63, z: 0, block_name: "cobblestone" }],
  });
  assert.deepEqual(withExactCorner.cells.find((cell) => cell.x === 4 && cell.y === 63),
    { x: 4, y: 63, z: 0, blockName: "cobblestone" });
});

test("a finished structure is reported complete with what was placed", async () => {
  const { bot, physics } = structureWorld();
  const result = await buildStructure(
    bot,
    {
      cells: cells([
        [2, 64, 0],
        [3, 64, 0],
      ]),
      removeWrongBlocks: false,
    },
    {},
    physics,
  );
  assert.equal(result.status, "succeeded");
  assert.ok(result.structure);
  assert.equal(result.structure.placed, 2);
  assert.deepEqual(result.structure.left, []);
  assert.match(formatBuildStructureResult(result), /Every cell of the structure holds its block \(2 cells\)/);
});

const netherFrame = { x: 4, y: 64, z: 0 };

function netherPortalBuilder(carried: Record<string, number>) {
  const world = structureWorld({ feet: new Vec3(4, 64, 1), carried });
  const { bot, put, physics } = world;
  bot.game.dimension = "the_nether";
  for (let x = 3; x <= 6; x += 1) {
    put(new Vec3(x, 63, 0), "air");
    put(new Vec3(x, 62, 0), "stone");
  }
  const action = createBuildStructureAction(bot, {} as never, physics);
  return { ...world, action };
}

test("a portal built in the Nether uses carried netherrack when there is no cobblestone", async () => {
  const { bot, blocks, action } = netherPortalBuilder({ obsidian: 10, netherrack: 4 });
  const result = await action.execute(action.parse({ portal_frame: netherFrame }), {});
  assert.equal(result.status, "succeeded", formatBuildStructureResult(result));
  assert.equal(result.structure?.placed, 14);
  for (const x of [3, 6]) for (const y of [63, 67])
    assert.equal(blocks.get(`${x},${y},0`)?.name, "netherrack");
  assert.equal([...blocks.values()].filter((block) => block.name === "obsidian").length, 10);
  assert.deepEqual(bot.inventory.items(), []);
});

test("portal corner selection preserves existing supports and reserves explicit stock before following policy", async () => {
  const { bot, blocks, put, action } = netherPortalBuilder({ obsidian: 10, netherrack: 2, basalt: 2, sand: 16 });
  put(new Vec3(3, 63, 0), "cobblestone");
  put(new Vec3(3, 67, 0), "netherrack");
  setNavigationPolicyProvider(bot, () => ({ ...DEFAULT_NAVIGATION_POLICY, scaffold_blocks: ["sand", "netherrack", "basalt"] }));
  const request = action.parse({
    portal_frame: netherFrame,
    blocks: [{ x: 2, y: 64, z: 0, block_name: "netherrack" }],
    remove_wrong_blocks: true,
  });
  const result = await action.execute(request, {});
  assert.equal(result.status, "succeeded", formatBuildStructureResult(result));
  assert.equal(result.structure?.dug, 0);
  assert.deepEqual(["3,63,0", "3,67,0", "6,63,0", "6,67,0", "2,64,0"].map((key) => blocks.get(key)?.name),
    ["cobblestone", "netherrack", "basalt", "basalt", "netherrack"]);
});

test("a portal support shortage reports the best stock before spending any obsidian", async () => {
  const { bot, placements, action } = netherPortalBuilder({ obsidian: 14, netherrack: 2, basalt: 1 });
  const result = await action.execute(action.parse({ portal_frame: netherFrame }), {});
  assert.equal(result.status, "failed");
  assert.match(formatBuildStructureResult(result), /Need 4 safe full scaffold blocks.*Best available is 2 netherrack\. Add 2 more/);
  assert.deepEqual(placements, []);
  assert.equal(bot.inventory.items().find((item) => item.name === "obsidian")?.count, 14);
});

test("the audit says why each wrong cell was left, naming the block in the way and the shortfall", async () => {
  const { bot, put, physics } = structureWorld({ carried: { cobblestone: 1 } });
  put(new Vec3(2, 64, 0), "oak_leaves");
  const result = await buildStructure(
    bot,
    {
      cells: cells([
        [2, 64, 0],
        [3, 64, 0],
        [4, 64, 0],
      ]),
      removeWrongBlocks: false,
    },
    {},
    physics,
  );
  if (result.status === "succeeded") assert.fail("leaves are not cobblestone and one block cannot fill two cells");
  assert.ok(result.structure);
  assert.equal(result.structure.placed, 1);
  assert.equal(result.structure.wrong, 2);
  assert.deepEqual(result.structure.left, [
    { reason: "holds_another_block", count: 1, named: [{ x: 2, y: 64, z: 0, holds: "oak_leaves" }] },
    { reason: "block_not_carried", count: 1, named: [{ x: 4, y: 64, z: 0 }] },
  ]);
  assert.deepEqual(result.structure.missing, [{ block: "cobblestone", count: 2 }]);
  assert.match(
    result.error,
    /BUILD_INCOMPLETE\] 2 cells still wrong: 1 hold another block \(oak_leaves at 2,64,0\); 1 need a block the bot does not carry \(4,64,0\); short of 2 cobblestone\./,
  );
  const markdown = formatBuildStructureResult(result);
  assert.match(markdown, /- Left wrong: 1 hold another block \(oak_leaves at 2,64,0\)/);
  assert.match(markdown, /- Missing: 2 cobblestone/);
});

test("a block Minecraft does not have is refused before anything moves", async () => {
  const { bot, physics, placements } = structureWorld();
  const result = await buildStructure(
    bot,
    { cells: cells([[2, 64, 0]], "unobtainium"), removeWrongBlocks: false },
    {},
    physics,
  );
  assert.equal(result.status, "failed");
  assert.match((result as { error: string }).error, /no block named unobtainium/);
  assert.deepEqual(placements, []);
  assert.equal(result.structure, null);
  assert.doesNotMatch(formatBuildStructureResult(result), /Every cell/);
});
