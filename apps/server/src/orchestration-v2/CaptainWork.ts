import {
  StoredThreadTags,
  type CaptainPilot,
  type SettledCaptain,
} from "@t3tools/contracts/threadTags";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import { transaction, type Policy } from "./CaptainPolicy.ts";

type Settled = Pick<SettledCaptain, "captain" | "title" | "projectId">;
const decodeTags = Schema.decodeSync(Schema.fromJsonString(StoredThreadTags));
type Workers = { captain: string; count: number };

// Use the owning server's projection, including settled rows outside a client's loaded pages.
export const settledPlanners = (sql: SqlClient.SqlClient, pilot: CaptainPilot) =>
  sql<Settled & { tags: string }>`
    SELECT thread_id AS captain, project_id AS projectId,
      CASE WHEN deleted_at IS NULL THEN title ELSE '' END AS title,
      coalesce(payload_json -> '$.tags', '[]') AS tags
    FROM orchestration_v2_projection_threads
    WHERE thread_id IN (SELECT value FROM json_each(${JSON.stringify(pilot.roster.map((r) => r.captain))}))
      AND (json_extract(payload_json, '$.settledAt') IS NOT NULL
        OR json_extract(payload_json, '$.settledOverride') = 'settled')
    ORDER BY thread_id
  `.pipe(NodeSqliteClient.readOnly);

export const readCaptainWork = Effect.fn("Captain.readWork")(function* (
  sql: SqlClient.SqlClient,
  policy: Policy,
  now: number,
) {
  const settled = yield* settledPlanners(sql, policy.pilot);
  if (!settled.length) return [];
  const workers = yield* sql<Workers>`
    SELECT json_extract(payload_json, '$.captainId') AS captain, count(*) AS count
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND json_extract(payload_json, '$.settledAt') IS NULL
      AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
      AND json_extract(payload_json, '$.captainId') IS NOT NULL
      AND json_extract(payload_json, '$.linkedCaptain') IS NULL
    GROUP BY captain
  `.pipe(NodeSqliteClient.readOnly);
  return summarizeCaptainWork(
    policy,
    settled.map((row) => ({ ...row, tags: decodeTags(row.tags) })),
    workers,
    now,
  );
});

export function summarizeCaptainWork(
  p: Policy,
  settled: readonly (Settled & { tags?: readonly string[] })[],
  workers: readonly Workers[],
  now: number,
) {
  const summaries = settled.map((row) => ({ ...row, workers: 0, linked: 0, mail: 0, requests: 0 }));
  const byThread = new Map(summaries.map((row) => [row.captain, row]));
  for (const binding of p.pilot.roster) {
    const current = byThread.get(binding.captain);
    if (current)
      for (const prior of binding.predecessors ?? []) byThread.set(prior.captain, current);
  }
  for (const row of workers) {
    const owner = byThread.get(row.captain);
    if (owner) owner.workers += row.count;
  }
  const byName = (name: unknown) => byThread.get(p.projects[String(name)]?.captain ?? "");
  transaction(p, (db) => {
    // Absence from a peer response is not a settlement receipt.
    for (const row of db
      .prepare(`SELECT l.captain, count(*) AS n FROM linked_launch l
      LEFT JOIN linked_closed c USING(environment,ticket)
      LEFT JOIN linked_attempts a USING(environment,ticket)
      WHERE c.ticket IS NULL AND (l.worker IS NOT NULL OR a.possible IS NOT 0) GROUP BY l.captain`)
      .all()) {
      const owner = byThread.get(String(row.captain));
      if (owner) owner.linked += Number(row.n);
    }
    for (const row of db
      .prepare(`SELECT recipient, count(*) AS n FROM captain_inbox_v3
      WHERE state IN ('open','claimed') AND (until_at IS NULL OR until_at>?) GROUP BY recipient`)
      .all(now)) {
      const owner = byName(row.recipient);
      if (owner) owner.mail += Number(row.n);
    }
    for (const row of db
      .prepare(`SELECT r.sender, r.recipient FROM request r
      LEFT JOIN objective o ON r.objective=o.id WHERE r.state IN ('pending','answered')
      AND (r.objective IS NULL OR (o.state='active' AND (o.until_at IS NULL OR o.until_at>?)))
      UNION ALL SELECT o.lead, t.owner FROM objective o JOIN topic t ON t.name=o.topic
      WHERE o.state IN ('offered','active') AND (o.until_at IS NULL OR o.until_at>?)`)
      .all(now, now)) {
      const sender = byName(row.sender);
      const recipient = byName(row.recipient);
      if (sender) sender.requests++;
      if (recipient && sender !== recipient) recipient.requests++;
    }
  });
  return summaries;
}
