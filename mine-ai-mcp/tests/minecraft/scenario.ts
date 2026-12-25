import type { ClientCompletion, ScenarioDefinition } from "mine-labs/client";
import type { ActionOutput, ActionResult } from "@aibengineering/mine-ai-mcp";

export interface ScenarioCall extends ActionOutput<string, ActionResult> {
  readonly summary: string;
}

export interface ScenarioContext {
  readonly scenario: ScenarioDefinition;
  readonly username: string;
  waitForTicks(ticks: number): Promise<void>;
  call(action: string, input: Record<string, unknown>): Promise<ScenarioCall>;
}

export type ScenarioRun = (context: ScenarioContext) => Promise<ClientCompletion>;
