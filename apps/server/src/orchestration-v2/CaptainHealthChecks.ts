import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import {
  captainRoster,
  StoredThreadTags,
  type CaptainIssueKind,
} from "@t3tools/contracts/threadTags";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";
import { handles, type Policy } from "./CaptainPolicy.ts";
import { shellRunSql } from "./shellRunSql.ts";

type Issue = { kind: CaptainIssueKind; thread?: string; count: number };
type LinkedResult = {
  ticket: string;
  worker: string;
  captain: string;
  run: string;
  status: string;
  seenAt: number;
};
const ids = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const tagsOf = Schema.decodeSync(Schema.fromJsonString(StoredThreadTags));
const minute = 60_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const day = 1440 * minute;

// Retain totals even if the list of examples has to be truncated.
function findings() {
  const groups = new Map<CaptainIssueKind, Map<string | undefined, Issue>>();
  return {
    add(kind: CaptainIssueKind, thread?: string, count = 1) {
      let group = groups.get(kind);
      if (!group) {
        group = new Map();
        groups.set(kind, group);
      }
      const key = group.size < 5 || group.has(thread) ? thread : undefined;
      const issue = group.get(key) ?? { kind, ...(key ? { thread: key } : {}), count: 0 };
      issue.count += count;
      group.set(key, issue);
    },
    issues: () => Array.from(groups.values()).flatMap((g) => Array.from(g.values())),
  };
}

type Thread = {
  id: string;
  project: string;
  owner: string | null;
  linked: number;
  settled: number;
  tags: string;
  agent: number;
  idle: string | null;
  stale: number;
  failedCi: number;
  status: string | null;
};

// Mirror isListedThreadLineage. Nested work is represented by its parent.
const listed = (sql: SqlClient.SqlClient) => sql`
  t.deleted_at IS NULL AND t.archived_at IS NULL
  AND t.payload_json->>'$.lineage.relationshipToParent' IS NOT 'subagent'
  AND t.payload_json->>'$.lineage.sideChat' IS NOT 1 AND t.payload_json->>'$.lineage.workflowStep' IS NOT 1
  AND t.payload_json->>'$.handoff.state' IS NOT 'departed'`;

// Only report explicit links. Stack discovery can add unrelated PRs and
// settled snapshots may stop refreshing, so these are last-known states.
const openPr = (sql: SqlClient.SqlClient) => sql`
  value->>'$.source' IN ('created','agent','manual') AND value->>'$.snapshot.state'='open'`;

// Look at the first user dispatch, not a title or a later mention. Only IDs
// leave SQLite. Keep the token boundary in sync with isPlannerCommand.
const plannerStarts = (sql: SqlClient.SqlClient, since: string) => sql<{
  id: string;
  project: string;
}>`
  SELECT t.thread_id id, t.project_id project
  FROM orchestration_v2_projection_threads t
  CROSS JOIN orchestration_v2_projection_runs r ON r.thread_id=t.thread_id AND r.ordinal=1
  CROSS JOIN orchestration_v2_projection_messages m ON m.message_id=r.payload_json->>'$.userMessageId'
    AND m.thread_id=t.thread_id
  WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND m.created_at>=${since}
    AND t.payload_json->>'$.createdBy'='user'
    AND t.payload_json->>'$.settledAt' IS NULL AND t.payload_json->>'$.settledOverride' IS NOT 'settled'
    AND t.payload_json->>'$.captainId' IS NULL AND t.payload_json->>'$.linkedCaptain' IS NULL
    AND t.payload_json->>'$.historyOrigin' IS NULL AND t.payload_json->>'$.handoff' IS NULL
    AND t.payload_json->>'$.delegatedFrom' IS NULL AND t.payload_json->>'$.linkOrigin' IS NULL
    AND t.payload_json->>'$.forkedFrom' IS NULL AND t.payload_json->>'$.lineage.parentThreadId' IS NULL
    AND t.payload_json->>'$.lineage.relationshipToParent' IS NULL
    AND t.payload_json->>'$.lineage.sideChatContextThreadId' IS NULL
    AND t.payload_json->>'$.lineage.sideChat' IS NOT 1 AND t.payload_json->>'$.lineage.workflowStep' IS NOT 1
    AND m.role='user' AND m.payload_json->>'$.createdBy'='user'
    AND m.payload_json->>'$.creationSource' IN ('web','mobile')
    AND m.payload_json->>'$.context.guest' IS NULL AND m.payload_json->>'$.scheduledTaskId' IS NULL
    AND m.payload_json->>'$.senderThreadId' IS NULL AND m.payload_json->>'$.linkedSender' IS NULL
    AND substr(m.payload_json->>'$.text',1,8) IN ('$planner','/planner')
    AND (length(m.payload_json->>'$.text')=8 OR unicode(substr(m.payload_json->>'$.text',9,1)) IN
      (9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))
`;

// Both manual and automatic settlements set the same override and can backdate
// settledAt. Check the latest accepted command, not the display timestamp.
const recentSettlements = (sql: SqlClient.SqlClient, cutoff: string, since: string) =>
  sql<{
    id: string;
    automatic: number;
    open: number;
    protectedThread: number;
    ownedPr: number;
    owner: string | null;
    tags: string;
    linked: number;
  }>`
    SELECT t.thread_id id, c.command_type='thread.auto-settle' AND c.accepted_at>=${since} automatic,
      EXISTS (SELECT 1 FROM json_each(t.payload_json,'$.pullRequests') WHERE ${openPr(sql)}) open,
      (t.payload_json->>'$.createdBy'='user' OR
        json_array_length(t.payload_json,'$.pullRequests') > 0 OR t.payload_json->>'$.linkedPullRequest' IS NOT NULL OR
        t.payload_json->>'$.branchPullRequest' IS NOT NULL) protectedThread,
      t.payload_json->>'$.captainId' owner, t.payload_json->>'$.linkedCaptain' IS NOT NULL linked,
      coalesce(t.payload_json->'$.tags','[]') tags,
      EXISTS (SELECT 1 FROM json_each(t.payload_json,'$.pullRequests')
        WHERE value->>'$.source'='created' AND value->>'$.createdInThreadId'=t.thread_id
        AND value->>'$.snapshot.state' IN ('merged','closed')) ownedPr
    FROM orchestration_v2_projection_threads t
    CROSS JOIN orchestration_command_receipts c ON c.command_id=(
      SELECT command_id FROM orchestration_command_receipts
        WHERE aggregate_kind='thread' AND aggregate_id=t.thread_id AND status='accepted'
          AND accepted_at>=${cutoff} AND command_type IN ('thread.settle','thread.auto-settle','thread.unsettle')
        ORDER BY result_sequence DESC LIMIT 1)
    WHERE ${listed(sql)} AND t.updated_at>=${cutoff}
      AND t.payload_json->>'$.settledOverride'='settled' AND c.command_type!='thread.unsettle'
  `;

export const checkCaptainHealth = Effect.fn("Captain.checkHealth")(function* (
  sql: SqlClient.SqlClient,
  policy: Policy,
  now: number,
  since: number,
  peers: ReadonlyMap<string, number>,
  linkedResults: ReadonlyMap<string, readonly LinkedResult[]> = new Map(),
  automaticSince = since,
) {
  const { pilot } = policy;
  const { isSilentShellRun } = shellRunSql(sql);
  const owners = new Map(
    pilot.roster.flatMap((row) =>
      [row, ...(row.predecessors ?? [])].map((prior) => [prior.captain, row] as const),
    ),
  );
  const weekStart = Math.max(since, now - 7 * day);
  const start = iso(since);
  const { threads, expected, starts, settled } = yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const threads = yield* sql<Thread>`
      SELECT t.thread_id id, t.project_id project, t.payload_json->>'$.captainId' owner,
        t.payload_json->>'$.linkedCaptain' IS NOT NULL linked,
        t.payload_json->>'$.settledAt' IS NOT NULL OR t.payload_json->>'$.settledOverride' IS 'settled' settled,
        coalesce(t.payload_json->'$.tags','[]') tags,
        t.payload_json->>'$.createdBy'='agent' agent,
        EXISTS (SELECT 1 FROM json_each(t.payload_json,'$.pullRequests')
          WHERE ${openPr(sql)} AND value->>'$.snapshot.checksState'='failing') failedCi,
        r.status status,CASE WHEN r.status='completed'
          AND t.payload_json->>'$.settledOverride' IS NULL AND t.payload_json->>'$.pinnedAt' IS NULL
          AND t.payload_json->>'$.autoSettleDisabledAt' IS NULL
          AND coalesce(t.payload_json->>'$.snoozedUntil','')<=${iso(now)}
          AND NOT EXISTS (SELECT 1 FROM json_each(t.payload_json,'$.guestShare.messages') WHERE value->>'$.status'='pending')
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id=t.thread_id AND status='pending')
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id=t.thread_id AND status IN ('queued','preparing','starting','running','waiting'))
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads
            WHERE thread_id=t.thread_id AND json_array_length(payload_json,'$.pendingBackgroundTasks')>0)
          THEN r.run_id END idle,
        r.completed_at<=${iso(now - day)}
          AND NOT EXISTS (SELECT 1 FROM json_each(t.payload_json,'$.pullRequests')
            WHERE value->>'$.source' IS NOT 'stack-dismissed'
              AND (value->>'$.watch' IS NOT NULL OR coalesce(value->>'$.snapshot.state','open')='open')) stale
      FROM orchestration_v2_projection_threads t
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=(
        SELECT latest.run_id FROM orchestration_v2_projection_runs latest
        WHERE latest.thread_id=t.thread_id AND NOT ${isSilentShellRun("latest")}
        ORDER BY latest.ordinal DESC LIMIT 1)
      WHERE ${listed(sql)} AND
        (t.payload_json->>'$.captainId' IS NOT NULL OR t.payload_json->>'$.linkedCaptain' IS NOT NULL
         OR (t.payload_json->>'$.settledAt' IS NULL AND t.payload_json->>'$.settledOverride' IS NOT 'settled'
             AND (t.payload_json->>'$.createdBy'='agent' OR json_array_length(t.payload_json,'$.pullRequests')>0))
         OR t.thread_id IN (SELECT value FROM json_each(${ids(pilot.roster.map((p) => p.captain))})))
    `;
        // Independent of the delivery loop. A healthy mailbox can be empty because
        // a worker never posted, so start with eligible terminal runs.
        const expected = yield* sql<{ worker: string; run: string; status: string }>`
      SELECT r.thread_id worker, r.run_id run, r.status
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_threads worker ON worker.thread_id=r.thread_id
      WHERE r.ordinal >= coalesce(worker.payload_json->>'$.captainFromOrdinal',1)
        AND r.thread_id IN (SELECT value FROM json_each(${ids(
          threads
            .filter(
              (t) =>
                !t.linked &&
                t.owner &&
                owners.has(t.owner) &&
                tagsOf(t.tags).includes("captain:return"),
            )
            .map((t) => t.id),
        )}))
        AND r.status IN ('completed','failed','cancelled','interrupted')
        AND r.completed_at>=${iso(weekStart)}
        AND r.completed_at<=${iso(now - 5 * minute)}
        AND NOT ${isSilentShellRun("r")}
    `;
        const starts = pilot.automatic ? yield* plannerStarts(sql, iso(automaticSince)) : [];
        const settled = yield* recentSettlements(sql, iso(now - 7 * day), start);
        return { threads, expected, starts, settled };
      }),
    )
    .pipe(NodeSqliteClient.readOnly);

  const { add, issues } = findings();
  const byId = new Map(threads.map((t) => [t.id, t]));
  const active = new Set(
    pilot.roster
      .filter((p) => {
        const t = byId.get(p.captain);
        return t && t.project === p.project && !t.settled && t.status !== "failed";
      })
      .map((p) => p.captain),
  );
  const stats = { planners: active.size, workers: 0, results: 0, archived: 0, notices: 0 };
  for (const t of starts) {
    if (owners.get(t.id)?.project !== t.project) add("missing-planner", t.id);
  }
  for (const t of settled) {
    if (t.open) add("settled-open-pr", t.id);
    if (!t.automatic) continue;
    if (
      t.linked ||
      owners.has(t.id) ||
      (pilot.sidebar && t.protectedThread && !t.ownedPr) ||
      (t.owner && (!owners.has(t.owner) || !captainRoster(tagsOf(t.tags)).finished))
    )
      add("settlement", t.id);
  }
  for (const t of threads) {
    if (t.settled) continue;
    if (t.failedCi) add("failed-ci", t.id);
    const tags = tagsOf(t.tags);
    const idle =
      t.idle &&
      !tags.some((tag) => tag.startsWith("action:")) &&
      !pilot.followUps?.some((f) => f.thread === t.id && f.run === t.idle);
    if (!t.linked && !t.owner) {
      if (t.agent && !owners.has(t.id)) {
        if (tags.some((tag) => tag.startsWith("owner:"))) add("missing-owner", t.id);
        else if (idle) add("unassigned", t.id);
      }
      continue;
    }
    // Count each linked worker at its owning planner, even if both servers are connected.
    if (!t.linked) stats.workers++;
    const owner = t.owner && owners.get(t.owner);
    if (
      !t.linked &&
      (!owner ||
        !active.has(owner.captain) ||
        (owner.project !== t.project && !tags.includes("captain:return")))
    )
      add("missing-owner", t.id);
    else if (t.stale && idle) add("stale-worker", t.id);
  }

  if (!pilot.roster.length) {
    // The first planner may not have initialized a mailbox yet.
    const exists = yield* FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.exists(policy.database)),
      Effect.provide(NodeFileSystem.layer),
    );
    if (!exists) return { ...stats, issues: issues() };
  }
  using db = new NodeSqlite.DatabaseSync(policy.database, { readOnly: true, timeout: 250 });
  db.exec("PRAGMA query_only=ON; BEGIN");
  if (db.prepare("SELECT environment FROM binding").get()?.environment !== policy.env)
    throw new Error("Wrong captain mailbox");
  const week = weekStart / 1000;
  const totals = db
    .prepare(`SELECT count(*) results, count(*) FILTER(WHERE state='archived') archived
    FROM mail WHERE kind='result' AND posted>=?`)
    .get(week);
  stats.results = Number(totals?.results);
  stats.archived = Number(totals?.archived);
  stats.notices = Number(
    db.prepare("SELECT count(*) n FROM notice WHERE status!='skipped' AND at>=?").get(week)?.n,
  );

  const receipt = db.prepare(`SELECT r.recipient FROM worker_result r JOIN mail m
    ON m.id='result/'||r.id AND m.recipient=r.recipient AND m.kind='result'
    WHERE r.worker=? AND r.run=? AND r.status=? AND m.state IN ('open','claimed','archived')`);
  for (const row of expected) {
    const id = byId.get(row.worker)?.owner;
    const owner = id && owners.get(id);
    const recipient = receipt.get(row.worker, row.run, row.status)?.recipient;
    if (!owner || typeof recipient !== "string" || !handles(owner).includes(recipient))
      add("missing-result", row.worker);
  }

  // Match a peer only within the pairing and ticket the originating captain
  // actually used. The composite worker key alone does not prove delivery.
  const ticket = db.prepare(`SELECT environment, worker FROM linked_launch l
    LEFT JOIN linked_attempts a USING(environment,ticket)
    WHERE environment=? AND ticket=? AND paired_at=? AND captain=?
      AND (worker IS NOT NULL OR a.possible IS NOT 0)`);
  const linkedReceipt = db.prepare(`SELECT r.recipient FROM worker_result r
    JOIN linked_result l ON l.id=r.id AND l.environment=? AND l.worker=?
    JOIN mail m ON m.id='result/'||r.id AND m.recipient=r.recipient AND m.kind='result'
    WHERE r.worker=? AND r.run=? AND r.status=? AND m.state IN ('open','claimed','archived')`);
  for (const pair of db.prepare("SELECT DISTINCT environment,paired_at FROM linked_launch").all()) {
    const key = ids([String(pair.environment), String(pair.paired_at)]);
    const peer = String(pair.environment);
    const observed = linkedResults.get(key);
    if (!observed || now - (peers.get(key) ?? 0) >= 15 * minute) continue;
    for (const row of observed) {
      const owner = owners.get(row.captain);
      if (!owner || now - row.seenAt < 5 * minute) continue;
      const launch = ticket.get(peer, row.ticket, String(pair.paired_at), row.captain);
      if (!launch || (launch.worker !== null && launch.worker !== row.worker)) continue;
      const worker = "linked:" + peer.length + ":" + peer + ":" + row.worker;
      const recipient = linkedReceipt.get(peer, row.worker, worker, row.run, row.status)?.recipient;
      if (typeof recipient !== "string" || !handles(owner).includes(recipient))
        add("missing-result", owner.captain);
    }
  }

  for (const row of db
    .prepare(`SELECT l.environment,l.paired_at,l.captain,count(l.worker) workers
    FROM linked_launch l LEFT JOIN linked_closed c USING(environment,ticket)
    LEFT JOIN linked_attempts a USING(environment,ticket)
    WHERE c.ticket IS NULL AND (l.worker IS NOT NULL OR a.possible IS NOT 0)
    GROUP BY l.environment,l.paired_at,l.captain`)
    .all()) {
    const owner = owners.get(String(row.captain));
    stats.workers += Number(row.workers);
    if (!owner || !active.has(owner.captain)) add("missing-owner");
    else if (
      now - (peers.get(ids([String(row.environment), String(row.paired_at)])) ?? since) >=
      15 * minute
    )
      add("offline", owner.captain);
  }
  // Read an existing mailbox without bootstrapping it on upgrade.
  const inbox = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='captain_inbox_v3'")
    .get()
    ? "captain_inbox_v3"
    : "captain_inbox_v2";
  for (const row of db
    .prepare(`WITH attempts AS (
      SELECT j.value item, count(*) tries, max(n.at) last, max(n.status IN ('reserved','uncertain')) uncertain
      FROM notice n,json_each(n.items) j WHERE n.status!='skipped' GROUP BY j.value)
    SELECT m.recipient,a.uncertain,count(*) n
    FROM attempts a JOIN ${inbox} m ON m.id=a.item
    WHERE (m.state='open' OR (m.state='claimed' AND m.deadline<=?))
      AND (m.until_at IS NULL OR m.until_at>?) AND (a.tries>=3 OR a.uncertain)
      AND a.last<=? GROUP BY m.recipient,a.uncertain`)
    .all(now / 1000, now / 1000, now / 1000 - 300)) {
    const owner = policy.projects[String(row.recipient)];
    if (owner && active.has(owner.captain))
      add(row.uncertain ? "uncertain" : "unread", owner.captain, Number(row.n));
  }
  return { ...stats, issues: issues() };
});
