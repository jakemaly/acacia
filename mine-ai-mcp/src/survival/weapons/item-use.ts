import type { Bot } from "mineflayer";
import { waitForPhysicsTicks } from "../../utils/physics-ticks.js";
import { recordCombatResourceReceipt } from "../../execution/combat-resource-receipts.js";


import { SHIELD_READY_TICKS } from "../perception/combat/observations.js";
interface BowDraw extends Disposable {
  release(): void;
}

export class CombatItemUse {
  #posture: "idle" | "shield" | "drawing" = "idle";
  readonly #bot: Bot;
  readonly #holdFacing: (ticks: number) => Promise<void>;

  constructor(bot: Bot, holdFacing: (ticks: number) => Promise<void>,
    private readonly trace: (event: { stage: string; posture: string; usingHeldItem: boolean }) => void = () => {}) {
    this.#bot = bot;
    this.#holdFacing = holdFacing;
  }
  private record(stage: string): void {
    this.trace({ stage, posture: this.#posture, usingHeldItem: this.#bot.usingHeldItem });
  }

  get shieldRaised(): boolean {
    return this.#posture === "shield";
  }
  get drawingBow(): boolean { return this.#posture === "drawing"; }

  invalidateShield(): void {
    if (this.#posture === "shield") this.#posture = "idle";
    this.record("shield_invalidated");
  }

  async raiseShield(): Promise<void> {
    if (this.shieldRaised) { this.record("shield_activation_skipped"); return; }
    this.#cancelDraw();
    this.activateShield();
    await this.#holdFacing(SHIELD_READY_TICKS);
  }

  async guardUntil<Outcome>(assess: () => Outcome | null): Promise<Outcome> {
    await this.raiseShield();
    for (;;) {
      const outcome = assess();
      if (outcome !== null) return outcome;
      await this.#holdFacing(1);
    }
  }

  activateShield(): void {
    this.#bot.activateItem(true);
    this.#posture = "shield";
    this.record("shield_activated");
  }

  lowerShield(): void {
    this.#bot.deactivateItem();
    this.#posture = "idle";
    this.record("shield_lowered");
  }

  drawBow(): BowDraw {
    this.#cancelDraw();
    this.lowerShield();
    this.#bot.activateItem();
    this.#posture = "drawing";
    this.record("bow_draw_started");
    return {
      release: () => {
        this.#bot.deactivateItem();
        recordCombatResourceReceipt(this.#bot, { kind: "arrow_release_command" });
        this.#posture = "idle";
        this.record("bow_released");
      },
      [Symbol.dispose]: () => this.#cancelDraw(),
    };
  }

  #cancelDraw(): void {
    if (this.#posture !== "drawing") return;
    const slot = this.#bot.quickBarSlot;
    this.#bot.setQuickBarSlot((slot + 1) % 9);
    this.#bot.setQuickBarSlot(slot);
    this.#posture = "idle";
    this.record("bow_cancelled");
  }

  async neutralise(settleMovement: () => Promise<void>, ownerSignal: AbortSignal, keepShield = false): Promise<void> {
    const lower = () => {
      if (keepShield && this.shieldRaised) this.record("shield_kept");
      else this.lowerShield();
    };
    try {
      this.#cancelDraw();
      lower();
    } finally {
      try {
        try {
          await waitForPhysicsTicks(this.#bot, 1, ownerSignal);
        } catch (cause) {
          if (!ownerSignal.aborted) throw cause;
        }
        lower();
      } finally {
        try {
          await settleMovement();
        } finally {
          this.#bot.clearControlStates();
        }
      }
    }
  }
}
