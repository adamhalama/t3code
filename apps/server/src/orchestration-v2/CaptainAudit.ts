import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import type { CaptainHealth } from "@t3tools/contracts/threadTags";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { journal, totals, hour } from "./CaptainMonitor.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Isolated CLI process, no provider session or workspace.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Private temporary home for the weekly CLI only.
import * as NodeFSP from "node:fs/promises";

import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Native CLI paths.
import * as NodePath from "node:path";

class AuditFailure extends Schema.TaggedError<AuditFailure>()("CaptainAuditFailure", {}) {}
export const AuditText = Context.Reference<string | undefined>("t3/captain/auditText", {
  defaultValue: () => undefined,
});

// Local calendar arithmetic also covers the weeks when clocks change.
export function auditWeek(now: number) {
  const date = DateTime.toDateUtc(DateTime.makeUnsafe(now));
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  date.setHours(9, 0, 0, 0);
  if (date.getTime() > now) date.setDate(date.getDate() - 7);
  return {
    start: date.getTime(),
    key: [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map((n) => String(n).padStart(2, "0"))
      .join("-"),
  };
}

export type AuditStore = { path: string; env: string };
export function reserveAudit(store: AuditStore, health: CaptainHealth, now: number) {
  const { start, key } = auditWeek(now);
  if (start < health.since) return { state: "skip" } as const;
  return journal(store.path, store.env, (db) => {
    const weekly = db.prepare("SELECT weekly FROM observation").get()?.weekly;
    if (typeof weekly !== "number" || start < weekly) return { state: "skip" } as const;
    const prior = db.prepare("SELECT state FROM audits WHERE week=?").get(key);
    // A previous attempt could have reached the provider. Never spend twice on restart.
    if (prior) return { state: prior.state === "published" ? "skip" : "failed" } as const;
    const samples = db
      .prepare("SELECT summary FROM samples WHERE at>? ORDER BY at DESC LIMIT 200")
      .all(now - 168 * hour);
    let firstWorkers: number | undefined;
    const seen: Record<string, number> = {};
    for (const row of samples) {
      const summary = JSON.parse(String(row.summary)) as ReturnType<typeof totals>;
      firstWorkers = summary.workers;
      for (const kind of Object.keys(summary.findings)) seen[kind] = (seen[kind] ?? 0) + 1;
    }
    const placements = db
      .prepare(`SELECT section,reason,count(*) reports FROM placements WHERE at>?
     GROUP BY section,reason ORDER BY reports DESC LIMIT 25`)
      .all(now - 168 * hour);
    db.prepare("INSERT INTO audits VALUES(?,'reserved',?)").run(key, now);
    return {
      state: "run",
      key,
      evidence: {
        ...totals(health),
        firstWorkers,
        samples: samples.length,
        checksWithFinding: seen,
        placements,
      },
    } as const;
  });
}

export function completeAudit(store: AuditStore, key: string, ok: boolean, now: number) {
  journal(store.path, store.env, (db) =>
    db
      .prepare("UPDATE audits SET state=?,updated=? WHERE week=?")
      .run(ok ? "published" : "failed", now, key),
  );
}

// The isolated proxy profile has no user login, project instructions, MCP servers
// or plugins. Never fall back to a logged-in profile when setup or routing fails.
export function analyzeWeek(evidence: object) {
  const diagnostics = JSON.stringify(evidence);
  return Effect.tryPromise({
    try: async (signal) => {
      const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-captain-"));
      const home = NodePath.join(dir, ".codex");
      const output = NodePath.join(dir, "report.txt");
      const path = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
      const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv, timeout: number) =>
        new Promise<void>((resolve, reject) => {
          const child = NodeChildProcess.execFile(
            cmd,
            args,
            { cwd: dir, env, signal, timeout, maxBuffer: 512000 },
            (error) => (error ? reject(new AuditFailure()) : resolve()),
          );
          child.stdin?.end();
        });
      try {
        await run(
          NodePath.join(NodeOS.homedir(), ".config/easycli/codex-t450-home"),
          [home],
          { PATH: path, HOME: NodeOS.homedir() },
          20000,
        );
        await run(
          "codex",
          [
            "exec",
            "--ephemeral",
            "--skip-git-repo-check",
            "--ignore-rules",
            "--no-read-memories",
            "--no-subagents",
            "--sandbox",
            "read-only",
            "--web-search",
            "disabled",
            "--disable",
            "shell_tool",
            "--disable",
            "unified_exec",
            "--disable",
            "apps",
            "--disable",
            "plugins",
            "--model",
            "gpt-6.3-astra",
            "--effort",
            "medium",
            "--output-last-message",
            output,
            "Review these aggregate captain diagnostics from up to seven days. No tools. Write a brief plain text weekly audit with at most three bullets, no links. Identify outstanding work, recurring issues and one useful next step. Workers are open threads at the end, firstWorkers at the first check. Compare them. Neither proves pickup. Results count terminal run cards including failures. Archived means acknowledged cards only. Neither indicates success. Reminder attempts do not prove delivery. Findings are current and checksWithFinding counts snapshots, not distinct incidents. If no results, say insufficient evidence. Include placement feedback if present. Do not invent causes or claim you checked content. No automatic changes. Data: " +
              diagnostics,
          ],
          { PATH: path, HOME: dir, CODEX_HOME: home },
          180000,
        );
        const text = (await NodeFSP.readFile(output, "utf8")).trim();
        if (!text || text.length > 4000 || /https?:|\]\(/iu.test(text)) throw new AuditFailure();
        return text;
      } finally {
        await NodeFSP.rm(dir, { recursive: true, force: true });
      }
    },
    catch: () => new AuditFailure(),
  });
}
