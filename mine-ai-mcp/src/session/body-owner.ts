import type { BodyAbortCause, Continuation } from "./abort.js";
import type { RequestSnapshot } from "./request.js";

export interface BodyOwner {
  claim<Value>(
    name: string,
    reason: string,
    work: (signal: AbortSignal) => Promise<ClaimSettlement<Value>>,
    releaseAfterAdmission?: () => void,
  ): BodyClaim<Value>;
  holdBaseline(name: string, release: () => void): boolean;
  releaseBaseline(name: string): void;
  onOwnershipChange(listener: () => void): () => void;
  onBeforeForegroundResume(check: () => void): () => void;
  ownership(): BodyOwnership;
  request(): RequestSnapshot | null;
  status(): ActionRunnerStatus;
}

export interface ActionRunnerStatus {
  busy: boolean;
  activeAction: { action: string; startedAt: string } | null;
  owner: "idle" | "foreground" | "yielding" | "takeover";
}

export interface ClaimSettlement<Value> {
  readonly value: Value;
  readonly continuation: Continuation;
}

export interface BodyOwnership {
  readonly current: string | null;
  readonly reserved: string | null;
  readonly transfer: { readonly from: string; readonly to: string; readonly cause: BodyAbortCause } | null;
  readonly connected: boolean;
}

export type BodyClaim<Value> =
  | { readonly kind: "closed"; readonly cause: BodyAbortCause }
  | { readonly kind: "busy"; readonly activeAction: NonNullable<ActionRunnerStatus["activeAction"]> }
  | {
      readonly kind: "claimed";
      readonly interrupted: ActionRunnerStatus["activeAction"];
      readonly outcome: Promise<Value>;
    };
