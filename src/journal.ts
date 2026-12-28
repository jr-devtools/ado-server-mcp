import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export type JournalChange =
  | { kind: "fields"; workItemId: number; rev: number; before: Record<string, unknown> }
  | { kind: "create"; workItemId: number; rev: number; workItemType?: string }
  | { kind: "link_add"; workItemId: number; rev: number; rel: string; relationUrl: string }
  | { kind: "link_remove"; workItemId: number; rev: number; rel: string; relationUrl: string; attributes?: Record<string, unknown> }
  | { kind: "comment_add"; workItemId: number; commentId: number; rev?: number };

export interface JournalEntry {
  id: string;
  at: string;
  tool: string;
  /** The tool's action argument; absent for tools without one (bulk, templates). */
  action?: string;
  project: string;
  entries: JournalChange[];
}

type Line = JournalEntry | { undone: string; at: string };

/** Local undo journal (JSONL). Holds old field values, so it stays on this machine. */
export class Journal {
  readonly file: string;

  constructor(
    dir: string,
    private readonly retentionDays = 30,
    fileName = "journal.jsonl",
  ) {
    this.file = join(dir, fileName);
  }

  private read(): Line[] {
    if (!existsSync(this.file)) return [];
    const out: Line[] = [];
    for (const l of readFileSync(this.file, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        out.push(JSON.parse(l));
      } catch {
        /* skip damaged line */
      }
    }
    return out;
  }

  /** Entries oldest first, with `undone` set where an undo was done. */
  all(): Array<JournalEntry & { undone: boolean }> {
    const lines = this.read();
    const undone = new Set(lines.filter((l): l is { undone: string; at: string } => "undone" in l).map((l) => l.undone));
    return lines.filter((l): l is JournalEntry => "entries" in l).map((e) => ({ ...e, undone: undone.has(e.id) }));
  }

  count(): number {
    return this.all().length;
  }

  latest(): (JournalEntry & { undone: boolean }) | undefined {
    return this.all().at(-1);
  }

  get(id: string): (JournalEntry & { undone: boolean }) | undefined {
    return this.all().find((e) => e.id === id);
  }

  append(e: Omit<JournalEntry, "id" | "at">, now = new Date()): JournalEntry {
    const entry: JournalEntry = { id: randomBytes(4).toString("hex"), at: now.toISOString(), ...e };
    mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 });
    this.prune(now);
    appendFileSync(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    return entry;
  }

  markUndone(id: string, now = new Date()): void {
    appendFileSync(this.file, JSON.stringify({ undone: id, at: now.toISOString() }) + "\n", { mode: 0o600 });
  }

  /** Drops entries (and their undo markers) older than the retention period. */
  private prune(now: Date): void {
    const lines = this.read();
    if (!lines.length) return;
    const cutoff = now.getTime() - this.retentionDays * 86_400_000;
    const keepIds = new Set(lines.filter((l): l is JournalEntry => "entries" in l && Date.parse(l.at) >= cutoff).map((l) => l.id));
    const kept = lines.filter((l) => ("entries" in l ? keepIds.has(l.id) : keepIds.has(l.undone)));
    if (kept.length === lines.length) return;
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, kept.map((l) => JSON.stringify(l) + "\n").join(""), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
