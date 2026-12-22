/**
 * A lazily opened, shared resource (the PDF renderer's Chrome) that is closed after a period without use.
 * The idle countdown runs only while nothing is using the resource, so a long job can never lose it midway.
 */
export class IdleResource<T> {
  private current: Promise<T> | null = null;
  private active = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly open: () => Promise<T>, private readonly close: (r: T) => Promise<unknown>, private readonly idleMs: number) {}

  async use<R>(fn: (r: T) => Promise<R>): Promise<R> {
    this.active++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      const opening = (this.current ??= this.open());
      let r: T;
      try {
        r = await opening;
      } catch (e) {
        if (this.current === opening) this.current = null; // a failed start is not reused
        throw e;
      }
      return await fn(r);
    } finally {
      if (--this.active === 0) this.timer = setTimeout(() => void this.closeIdle(), this.idleMs).unref();
    }
  }

  /** Forgets a resource that ended by itself (for example a crashed browser) so the next use opens a new one. */
  discard(r: T) {
    const cur = this.current;
    cur?.then((x) => { if (x === r && this.current === cur) this.current = null; }, () => undefined);
  }

  private async closeIdle() {
    const cur = this.current;
    this.timer = null;
    this.current = null;
    const r = await cur?.catch(() => null);
    if (r) await this.close(r).catch(() => undefined);
  }
}
