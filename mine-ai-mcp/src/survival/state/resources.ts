import { Answered } from "./answered.js";
import { Budgets } from "./budgets.js";

export interface SurvivalResources {
  readonly answered: Answered;
  readonly budgets: Budgets;
}

export function survivalResources(): SurvivalResources {
  return { answered: new Answered(), budgets: new Budgets() };
}
