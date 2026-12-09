import { setTimeout as delay } from 'node:timers/promises';

const WINDOW_MS = 60_000;

/** Reserve a send slot synchronously after every wait, using the current window. */
export async function reserveSendSlot(
  timestamps: () => number[],
  save: (window: number[]) => void,
  limit: () => number,
  checkSession: () => void,
  now = Date.now,
  sleep: (ms: number) => Promise<void> = delay,
): Promise<void> {
  for (;;) {
    checkSession();
    const max = limit();
    if (max <= 0) return;
    const time = now();
    const active = timestamps().filter((timestamp) => time - timestamp < WINDOW_MS);
    if (active.length < max) {
      save([...active, time]);
      return;
    }
    await sleep(WINDOW_MS - (time - active[0]));
  }
}
