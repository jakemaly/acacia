export interface EventSource {
  on(event: string, listener: (...args: any[]) => void): any;
  off?(event: string, listener: (...args: any[]) => void): any;
  removeListener?(event: string, listener: (...args: any[]) => void): any;
}

export type SignalOutcome<T> = { kind: "signalled"; value: T } | { kind: "timeout" } | { kind: "cancelled" };

export interface ArmedSignal<T> {
  promise: Promise<SignalOutcome<T>>;
  settle: (timeoutMs: number) => Promise<SignalOutcome<T>>;
  cancel: () => void;
}

export interface SignalOptions {
  timeoutMs?: number;
  context?: { readonly signal?: AbortSignal };
}

export function armSignal<T>(
  emitters: EventSource | ReadonlyArray<EventSource>,
  eventNames: string | string[],
  check: () => T | null | undefined | false,
  { timeoutMs, context }: SignalOptions,
): ArmedSignal<T> {
  if (context?.signal?.aborted) {
    const cancelled = Promise.resolve<SignalOutcome<T>>({ kind: "cancelled" });
    return { promise: cancelled, settle: () => cancelled, cancel: () => {} };
  }
  const sighted = (value: NonNullable<T>): SignalOutcome<T> => ({ kind: "signalled", value });
  const lastLook = (): SignalOutcome<T> => {
    const late = check();
    return late ? sighted(late as NonNullable<T>) : { kind: "timeout" };
  };

  const immediate = check();
  if (immediate) {
    const settled = Promise.resolve(sighted(immediate as NonNullable<T>));
    return { promise: settled, settle: () => settled, cancel: () => {} };
  }

  let cancel = () => {};

  const promise = new Promise<SignalOutcome<T>>((resolve) => {
    const sources = Array.isArray(emitters) ? emitters : [emitters as EventSource];
    const events = Array.isArray(eventNames) ? eventNames : [eventNames];
    let timer: NodeJS.Timeout | null = null;
    let settled = false;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const source of sources) {
        for (const event of events) {
          if (typeof source.off === "function") {
            source.off(event, onEvent);
          } else if (typeof source.removeListener === "function") {
            source.removeListener(event, onEvent);
          }
        }
      }
      context?.signal?.removeEventListener("abort", onAbort);
    };

    const onEvent = () => {
      if (settled) return;
      const result = check();
      if (result) {
        cleanup();
        resolve(sighted(result as NonNullable<T>));
      }
    };

    const onAbort = () => {
      cleanup();
      resolve({ kind: "cancelled" });
    };

    cancel = () => {
      cleanup();
      resolve({ kind: "cancelled" });
    };

    for (const source of sources) {
      for (const event of events) source.on(event, onEvent);
    }
    context?.signal?.addEventListener("abort", onAbort);

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        const outcome = lastLook();
        cleanup();
        resolve(outcome);
      }, timeoutMs);
      if (typeof timer?.unref === "function") timer.unref();
    }
  });

  const settle = (deadlineMs: number): Promise<SignalOutcome<T>> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(lastLook()), deadlineMs);
      if (typeof timer?.unref === "function") timer.unref();
      void promise.then((outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
    });

  return { promise, settle, cancel };
}

export async function waitForSignal<T>(
  check: () => T | null | undefined | false,
  emitters: EventSource | ReadonlyArray<EventSource>,
  eventNames: string | string[],
  options: SignalOptions,
): Promise<T | null> {
  const outcome = await armSignal(emitters, eventNames, check, options).promise;
  return outcome.kind === "signalled" ? outcome.value : null;
}
