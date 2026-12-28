import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FREE_WRITES_PER_MONTH = 25;
export const TRIAL_DAYS = 14;

interface UsageState {
  v: 1;
  trialStartedAt?: string;
  /** Write actions per calendar month, keyed "YYYY-MM". */
  writes: Record<string, number>;
}

/** Local per-user state: trial start and monthly write count. Kept per OS user, not per collection. */
export class UsageStore {
  private readonly file: string;
  private state: UsageState;

  constructor(private readonly dir: string) {
    this.file = join(dir, "usage.json");
    this.state = this.load();
  }

  private load(): UsageState {
    try {
      const s = JSON.parse(readFileSync(this.file, "utf8"));
      if (s && s.v === 1 && typeof s.writes === "object") return s;
    } catch {
      /* first run */
    }
    return { v: 1, writes: {} };
  }

  private save(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  static monthKey(now: Date): string {
    return now.toISOString().slice(0, 7);
  }

  writesThisMonth(now = new Date()): number {
    return this.state.writes[UsageStore.monthKey(now)] ?? 0;
  }

  addWrites(n: number, now = new Date()): void {
    const key = UsageStore.monthKey(now);
    // Re-read so parallel clients of the same user add up.
    this.state = this.load();
    this.state.writes[key] = (this.state.writes[key] ?? 0) + n;
    // Keep the last 12 months only.
    const keys = Object.keys(this.state.writes).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - 12))) delete this.state.writes[k];
    this.save();
  }

  trialStartedAt(): Date | undefined {
    return this.state.trialStartedAt ? new Date(this.state.trialStartedAt) : undefined;
  }

  startTrial(now = new Date()): Date {
    this.state = this.load();
    if (!this.state.trialStartedAt) {
      this.state.trialStartedAt = now.toISOString();
      this.save();
    }
    return new Date(this.state.trialStartedAt);
  }
}
