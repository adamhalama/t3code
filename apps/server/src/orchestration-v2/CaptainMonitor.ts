import type { CaptainFeedback, CaptainHealth, CaptainPilot } from "@t3tools/contracts/threadTags";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as SqlClient from "effect/sql/SqlClient";
import { checkCaptainHealth } from "./CaptainHealthChecks.ts";
import { live } from "./CaptainPolicy.ts";

const day = 86_400_000;
export const monitorActive = (s: ServerSettings) =>
  s.captainMonitor?.enabled === true && s.captainPilot.mode === "active" && s.captainPilot.mailbox;
export const hour = 3_600_000;

type RemoteResult = {
  ticket: string;
  worker: string;
  captain: string;
  run: string;
  status: string;
  seenAt: number;
};
export function peerHealth() {
  const peers = new Map<string, number>();
  const results = new Map<string, readonly RemoteResult[]>();
  return {
    peers,
    results,
    observe(key: string, rows: readonly Omit<RemoteResult, "seenAt">[], now: number) {
      const previous = new Map(
        results.get(key)?.map((r) => [JSON.stringify([r.ticket, r.worker, r.run]), r.seenAt]),
      );
      results.set(
        key,
        rows.map((r) => ({
          ...r,
          seenAt: previous.get(JSON.stringify([r.ticket, r.worker, r.run])) ?? now,
        })),
      );
      peers.set(key, now);
    },
    clear() {
      peers.clear();
      results.clear();
    },
  };
}

// Keep diagnostics separate from the mailbox. Observation must never bootstrap,
// repair, expire or claim a card, even when the mailbox is inaccessible.
export function journal<T>(
  path: string,
  environment: string,
  use: (db: NodeSqlite.DatabaseSync) => T,
): T {
  using db = new NodeSqlite.DatabaseSync(path, { timeout: 250 });
  db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS monitor(id INTEGER PRIMARY KEY CHECK(id=1),environment TEXT NOT NULL,since INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS observation(id INTEGER PRIMARY KEY CHECK(id=1), automatic INTEGER,weekly INTEGER);
 CREATE TABLE IF NOT EXISTS samples(at INTEGER PRIMARY KEY, summary TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS placements(thread TEXT, section TEXT, reason TEXT, state TEXT, at INTEGER,
   PRIMARY KEY(thread,section,reason,state));
 CREATE TABLE IF NOT EXISTS audits(week TEXT PRIMARY KEY, state TEXT NOT NULL, updated INTEGER NOT NULL);`);
  const binding = db.prepare("SELECT environment FROM monitor").get();
  if (binding && binding.environment !== environment) throw new Error("Unrelated monitor");
  const value = use(db);
  db.exec("COMMIT");
  return value;
}

export function pauseObservation(path: string, env: string) {
  journal(path, env, (db) => db.exec("UPDATE monitor SET since=0; DELETE FROM observation"));
}

export const placementReport = Effect.fn("Captain.placementReport")(function* (
  sql: SqlClient.SqlClient,
  path: string,
  environment: string,
  feedback: CaptainFeedback,
  now: number,
) {
  const { thread, section, reason } = feedback;
  if (
    !/^(active|attention|pinned|inspect|personal|planners?|working|managed|unassigned|snoozed|settled|search|archived|other)$/u.test(
      section,
    ) ||
    !/^(personal|planner|audit|orphan|worker|linked|unassigned)$/u.test(reason)
  )
    throw new Error("Unsupported placement");
  const [row] = yield* sql<{
    creator: string;
    owned: number;
    linked: number;
    settled: number;
    status: string;
    action: number;
    pending: number;
  }>`
 SELECT payload_json->>'$.createdBy' creator,payload_json->>'$.captainId' IS NOT NULL owned,
 payload_json->>'$.linkedCaptain' IS NOT NULL linked,payload_json->>'$.settledAt' IS NOT NULL settled,
 COALESCE((SELECT status FROM orchestration_v2_projection_runs WHERE thread_id=t.thread_id ORDER BY ordinal DESC LIMIT 1),'idle') status,
 EXISTS (SELECT 1 FROM json_each(t.payload_json,'$.tags') WHERE value LIKE 'action:%') action,
 EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE thread_id=t.thread_id AND status='pending') pending
 FROM orchestration_v2_projection_threads t WHERE thread_id=${thread} AND deleted_at IS NULL`.pipe(
    NodeSqliteClient.readOnly,
  );
  if (!row) throw new Error("Thread unavailable");
  return journal(path, environment, (db) => {
    db.prepare("INSERT OR IGNORE INTO monitor VALUES(1,?,?)").run(environment, now);
    db.prepare(
      "INSERT INTO placements VALUES(?,?,?,?,?) ON CONFLICT DO UPDATE SET at=excluded.at WHERE placements.at<=excluded.at-86400000",
    ).run(thread, section, reason, JSON.stringify(row), now);
    return Number(
      db.prepare("SELECT count(*) n FROM placements WHERE at>=?").get(now - 7 * day)?.n,
    );
  });
});

export function totals(h: CaptainHealth) {
  const findings: Record<string, number> = {};
  for (const issue of h.issues) findings[issue.kind] = (findings[issue.kind] ?? 0) + issue.count;
  return {
    planners: h.planners,
    workers: h.workers,
    results: h.results,
    archived: h.archived,
    reminderAttempts: h.notices,
    feedback: h.feedback,
    findings,
  };
}

export const sampleHealth = Effect.fn("Captain.sampleHealth")(function* (
  sql: SqlClient.SqlClient,
  path: string,
  env: string,
  database: string,
  pilot: CaptainPilot,
  now: number,
  links: ReturnType<typeof peerHealth>,
  reporting: boolean,
) {
  const { since, automaticSince } = journal(path, env, (db) => {
    db.prepare("INSERT OR IGNORE INTO monitor VALUES(1,?,?)").run(env, now);
    db.prepare("UPDATE monitor SET since=? WHERE since=0").run(now);
    const since = Number(db.prepare("SELECT since FROM monitor").get()?.since);
    const initial = db.prepare("SELECT automatic,weekly FROM observation").get();
    const automaticSince = Number(initial?.automatic ?? now);
    db.prepare("INSERT OR REPLACE INTO observation VALUES(1,?,?)").run(
      pilot.automatic ? automaticSince : null,
      reporting ? Number(initial?.weekly ?? now) : null,
    );
    return { since, automaticSince };
  });
  const policy = live(pilot, database) ?? { pilot, database, env, projects: {} };
  if (policy.env !== env) throw new Error("Monitor binding changed");
  const sample = yield* checkCaptainHealth(
    sql,
    policy,
    now,
    since,
    links.peers,
    links.results,
    automaticSince,
  );
  return journal(path, env, (db) => {
    const cutoff = now - 28 * day;
    db.prepare("DELETE FROM samples WHERE at<?").run(cutoff);
    db.prepare("DELETE FROM placements WHERE at<?").run(cutoff);
    const feedback = Number(
      db.prepare("SELECT count(*) n FROM placements WHERE at>=?").get(now - 7 * day)?.n,
    );
    const health: CaptainHealth = {
      ...sample,
      since,
      checkedAt: now,
      feedback,
      auditFailed: false,
    };
    db.prepare("INSERT OR REPLACE INTO samples VALUES(?,?)").run(
      now,
      JSON.stringify(totals(health)),
    );
    return health;
  });
});

export function unavailable(now: number): CaptainHealth {
  return {
    since: now,
    checkedAt: now,
    planners: 0,
    workers: 0,
    results: 0,
    archived: 0,
    notices: 0,
    feedback: 0,
    auditFailed: false,
    issues: [{ kind: "unavailable", count: 1 }],
  };
}
