const WINDOW_MS = 60_000;
const SWEEP_AT = 1000;

/** In-memory sliding-window limiter: at most `limit` calls per key in any 60-second window. */
export class RateLimiter {
  private calls = new Map<string, number[]>();

  constructor(private now: () => number = Date.now) {}

  /** Records a call and returns true when it is allowed. A limit of 0 or less disables the limiter. */
  allow(key: string, limit: number): boolean {
    if (limit <= 0) return true;
    const t = this.now();
    const recent = (this.calls.get(key) ?? []).filter((x) => x > t - WINDOW_MS);
    if (recent.length >= limit) {
      this.calls.set(key, recent);
      return false;
    }
    recent.push(t);
    this.calls.set(key, recent);
    if (this.calls.size > SWEEP_AT) this.sweep(t);
    return true;
  }

  private sweep(t: number): void {
    for (const [k, v] of this.calls) {
      if (v.length === 0 || v[v.length - 1] <= t - WINDOW_MS) this.calls.delete(k);
    }
  }
}
