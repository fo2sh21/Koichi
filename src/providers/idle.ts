export class StallError extends Error {}

export function withinIdle<T>(p: Promise<T>, ms: number, onStall?: () => void): Promise<T> {
  if (ms <= 0) return p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stall = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Reject before onStall: cancelling a reader settles its pending read, which would otherwise win the race.
      reject(new StallError(`no response bytes for ${ms}ms`));
      onStall?.();
    }, ms);
  });
  return Promise.race([p, stall]).finally(() => clearTimeout(timer));
}
