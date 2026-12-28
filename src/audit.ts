import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface AuditLine {
  at: string;
  user: string;
  collection: string;
  tool: string;
  action: string;
  project: string;
  ids: Array<number | string>;
  fields: string[];
  count: number;
  result: "ok" | "error";
  error?: string;
}

/**
 * Appends one JSON line to the audit log. Append-only. Holds field names, never values, and never the PAT or password.
 * A failure to write is reported on stderr and does not undo the write that was already done.
 */
export function appendAudit(path: string, line: AuditLine): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(line) + "\n", { mode: 0o600 });
  } catch (err) {
    console.error(`ado-server-mcp: cannot write audit log ${path}: ${(err as Error).message}`);
  }
}
