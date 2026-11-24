/**
 * Resolves once `condition` holds, asking it every 10ms; rejects after
 * `timeoutMs`.
 */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for a condition`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Lets pending I/O and timers run before continuing. */
export function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface HandledPromise<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

/** A promise its holder settles by hand. */
export function handledPromise<T>(): HandledPromise<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
