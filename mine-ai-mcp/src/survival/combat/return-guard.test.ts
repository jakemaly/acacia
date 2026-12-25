import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { botFixture } from "../../test-support/bot.js";
import type { CombatPerception } from "../perception/combat/observations.js";
import { DEFAULT_COMBAT_POLICY } from "../policy/combat/contract.js";
import { observeFortressReturn } from "../state/fortress-return.js";
import { fortressReturnCanResume } from "./return-guard.js";

test("an equipped shield lets a scoped fortress return resume only between immediate threats", () => {
  const bot = botFixture({ dimension: "the_nether", blocks: { "8,64,0": "nether_portal" }, slots: { 45: { name: "shield" } } });
  const scope = new AbortController();
  let contact = false;
  const perception = { read: () => contact ? [{ meleeImminent: true }] : [] } as unknown as CombatPerception;
  const mayResume = () => fortressReturnCanResume(bot, perception, DEFAULT_COMBAT_POLICY);
  assert.equal(mayResume(), false);
  observeFortressReturn(bot, { x: 8, y: 64, z: 0 }, scope.signal);
  assert.equal(mayResume(), true);
  contact = true;
  assert.equal(mayResume(), false);
  contact = false;
  bot.entities[7] = {
    id: 7, name: "small_fireball", isValid: true, position: new Vec3(0.5, 65, 5.5), velocity: new Vec3(0, 0, -0.3),
  } as typeof bot.entity;
  assert.equal(mayResume(), false);
  delete bot.entities[7];
  bot.health = 11;
  assert.equal(mayResume(), false);
  bot.health = 20;
  assert.equal(mayResume(), true);
  scope.abort();
  assert.equal(mayResume(), false);
});
