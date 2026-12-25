import assert from "node:assert/strict";
import test from "node:test";
import { flatWorld } from "../../test-support/navigation.js";
import { threatClosingAhead, withdrawalTarget } from "./evade.js";

test("a short withdrawal widens clearance without stepping off a ledge or into fire", () => {
  const world = flatWorld();
  const from = { x: 0.5, y: 63, z: 0.5 };
  const threat = { x: -1, y: 63, z: 0.5 };
  assert.deepEqual(withdrawalTarget(world, from, [threat]), { x: 1.85, y: 63, z: 0.5 });
  for (let z = -2; z <= 2; z++) world.load({ x: 1, y: 62, z }, { stateId: 0 });
  const alternate = withdrawalTarget(world, from, [threat]);
  assert.notEqual(alternate, null, "there is still a lateral retreat on existing floor");
  assert.ok(alternate!.x < 0.7, "the swept body cannot touch the unsupported cell");
  for (const z of [-1, 1]) world.load({ x: 0, y: 63, z }, { stateId: 2, traits: { damaging: true } });
  assert.equal(withdrawalTarget(world, from, [threat]), null);
});

test("an evade sees a cube lying or carried on its route ahead, but not one beside, behind, distant or coming at it", () => {
  const sprint = { x: 0.15, z: 0 };
  const resting = { x: 213.8, z: -3.4 };
  const cubes = [
    { id: 3, position: resting, earlier: resting },
    { id: 2, position: { x: 193.8, z: 3.2 }, earlier: { x: 193.8, z: 3.2 } },
  ];
  assert.equal(threatClosingAhead({ x: 211.26, z: -4.5 }, sprint, cubes), 3);
  assert.equal(threatClosingAhead({ x: 210.41, z: -4.51 }, sprint, cubes), null, "3.35 blocks off it is not yet close");
  assert.equal(threatClosingAhead({ x: 211.26, z: -4.5 }, { x: 0.02, z: 0 }, cubes), null, "a stopped body runs into nothing");
  assert.equal(threatClosingAhead({ x: 215.5, z: -4.5 }, sprint, cubes), null, "a cube already passed is behind");
  assert.equal(threatClosingAhead({ x: 213.8, z: -6 }, sprint, cubes), null, "a cube beside the heading is not ahead");

  const knocked = [{ id: 3, position: resting, earlier: { x: 212.9, z: -3.3 } }];
  assert.equal(threatClosingAhead({ x: 211.26, z: -4.5 }, sprint, knocked), 3);
  const walker = [{ id: 19, position: resting, earlier: { x: 214.4, z: -3.4 } }];
  assert.equal(threatClosingAhead({ x: 211.26, z: -4.5 }, sprint, walker), null, "a walker is not lying in the route");
  const unseen = [{ id: 19, position: resting, earlier: null }];
  assert.equal(threatClosingAhead({ x: 211.26, z: -4.5 }, sprint, unseen), null);
});
