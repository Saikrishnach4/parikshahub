// The system clock can be told what time it is.
// In production the offset is 0 and this is just Date.now().
// The scenario runner moves time forward (for example, to the result publication
// minute) by writing an offset to Redis; every service picks it up within ~200 ms.
import type { Redis } from 'ioredis';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock you set by hand. Used by unit tests. */
export class ManualClock implements Clock {
  constructor(private current: Date) {}
  now(): Date {
    return new Date(this.current.getTime());
  }
  set(date: Date): void {
    this.current = date;
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export const CLOCK_OFFSET_KEY = 'ph:clock:offset-ms';

/** Real time plus an offset stored in Redis, shared by every service. */
export class SharedClock implements Clock {
  private offsetMs = 0;
  private timer?: NodeJS.Timeout;

  constructor(private redis: Redis, private refreshMs = 200) {}

  async start(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => {
      this.refresh().catch(() => {
        // Keep the last known offset if Redis is briefly unreachable.
      });
    }, this.refreshMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh(): Promise<void> {
    const raw = await this.redis.get(CLOCK_OFFSET_KEY);
    this.offsetMs = raw ? Number(raw) : 0;
  }

  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
}

/** Sets the shared offset so that "now" becomes `target`. Time only moves forward. */
export async function setSharedTime(redis: Redis, target: Date): Promise<number> {
  const current = Number((await redis.get(CLOCK_OFFSET_KEY)) ?? 0);
  const wanted = target.getTime() - Date.now();
  const offset = Math.max(current, wanted);
  await redis.set(CLOCK_OFFSET_KEY, String(offset));
  return offset;
}

export async function advanceSharedTime(redis: Redis, ms: number): Promise<number> {
  return redis.incrby(CLOCK_OFFSET_KEY, Math.round(ms));
}
