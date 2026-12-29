import { auditWeek, reserveAudit, completeAudit } from "./CaptainAudit.ts";
import {
  peerHealth,
  placementReport,
  sampleHealth,
  pauseObservation,
  journal,
  hour,
} from "./CaptainMonitor.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import { PILOT_OFF } from "@t3tools/contracts/threadTags";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { checkCaptainHealth } from "./CaptainHealthChecks.ts";
import { deliverWorkerResults } from "./CaptainMailbox.ts";
import { live, transaction, reserveLinkedLaunch, type Policy } from "./CaptainPolicy.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const layerTest = Layer.merge(SqlitePersistence.layerMemory, NodeServices.layer);
const now = 1_800_000_000_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const day = 86_400_000;
const recent = iso(now - 6 * 60_000);
const since = now - 2 * day;
const captain = {
  name: "current",
  project: "p",
  captain: "owner",
  predecessors: [{ name: "old", captain: "first" }],
};

const fixture = Effect.fn("fixture")(function* (sql: SqlClient.SqlClient) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "captain-check-" });
  yield* fs.writeFileString(path.join(folder, "environment-id"), "local");
  const policy = live(
    {
      ...PILOT_OFF,
      mode: "active",
      mailbox: true,
      sidebar: true,
      settlement: true,
      automatic: true,
      reminders: true,
      roster: [captain],
    },
    path.join(folder, "mail.sqlite"),
  )!;
  const initialize = () => {
    // Bootstrap the prior handle before transferring it.
    transaction(
      {
        ...policy,
        pilot: {
          ...policy.pilot,
          roster: [{ name: "old", project: "p", captain: "first" }],
        },
      },
      () => undefined,
    );
    transaction(policy, () => undefined);
  };
  return {
    policy,
    initialize,
    thread: (id: string, fields: object = {}) => sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id,project_id,title,default_provider,provider_instance_id,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES (${id},'p','private','codex','codex','auto','default',${recent},${recent},${encode({ createdBy: "user", ...fields })})`,
    run: (
      id: string,
      ordinal: number,
      at = recent,
      status = "completed",
    ) => sql`INSERT INTO orchestration_v2_projection_runs
      (run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
      VALUES (${id + ordinal},${id},${ordinal},'codex',${status},${at},${status === "completed" ? at : null},${encode({ userMessageId: "m" + id + ordinal })})`,
    prompt: (
      id: string,
      text: string,
      fields: object = {},
      ordinal = 1,
    ) => sql`INSERT INTO orchestration_v2_projection_messages
      (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      VALUES (${"m" + id + ordinal},${id},'user',0,${recent},${recent},${encode({ createdBy: "user", creationSource: "web", text, ...fields })})`,
    check: (p: Policy = policy, peers = new Map<string, number>()) =>
      checkCaptainHealth(sql, p, now, since, peers),
    fs,
  };
});

it.effect(
  "matches each terminal run to its own mail, including inherited receipts and excluding opt-outs and silent runs",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const f = yield* fixture(sql);
      f.initialize();
      yield* f.thread("owner");
      yield* f.thread("work", {
        captainId: "first",
        tags: ["owner:old", "captain:return", "private"],
      });
      yield* f.thread("manual", { captainId: "owner", tags: ["owner:current"] });
      yield* f.run("manual", 1);
      for (const n of [1, 2, 3, 4]) yield* f.run("work", n);
      yield* f.prompt("work", "/compact", { createdBy: "agent", creationSource: "server" }, 4);
      yield* f.run("work", 5, iso(now - 1000));
      const results = [1, 2, 3].map((n) => ({
        captain: "first",
        worker: "work",
        run: "work" + n,
        status: "completed",
      }));
      deliverWorkerResults(f.policy, results, now / 1000 - 350);
      transaction(f.policy, (db) =>
        db.exec(`
      UPDATE worker_result SET recipient='old' WHERE run='work1';
      UPDATE mail SET recipient='old',state='archived' WHERE id LIKE '%:work1';
      DELETE FROM mail WHERE id LIKE '%:work2';
      UPDATE worker_result SET status='failed' WHERE run='work3'`),
      );
      const before = yield* f.fs.readFile(f.policy.database);
      expect(yield* f.check()).toEqual({
        planners: 1,
        workers: 2,
        results: 2,
        archived: 1,
        notices: 0,
        issues: [{ kind: "missing-result", thread: "work", count: 2 }],
      });
      expect(yield* f.fs.readFile(f.policy.database)).toEqual(before);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.captainFromOrdinal',3) WHERE thread_id='work'`;
      expect((yield* f.check()).issues).toEqual([
        { kind: "missing-result", thread: "work", count: 1 },
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "finds missed first registrations with no initialized mailbox, excluding guests, forwarded starts and later messages",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const f = yield* fixture(sql);
      const empty = { ...f.policy, projects: {}, pilot: { ...f.policy.pilot, roster: [] } };
      for (const id of ["cmd", "slash", "guest", "fork", "forwarded", "near", "later"]) {
        yield* f.thread(id, id === "fork" ? { forkedFrom: {} } : {});
        yield* f.run(id, 1);
      }
      yield* f.prompt("cmd", "$planner\nprivate");
      yield* f.prompt("slash", "/planner", { creationSource: "mobile" });
      yield* f.prompt("guest", "/planner", { context: { guest: {} } });
      yield* f.prompt("fork", "/planner");
      yield* f.prompt("forwarded", "/planner", { senderThreadId: "external" });
      yield* f.prompt("near", "$plannerish");
      yield* f.prompt("later", "ordinary");
      yield* f.run("later", 2);
      yield* f.prompt("later", "/planner", {}, 2);
      expect((yield* f.check(empty)).issues).toEqual([
        { kind: "missing-planner", thread: "cmd", count: 1 },
        { kind: "missing-planner", thread: "slash", count: 1 },
      ]);
      expect(yield* f.fs.exists(f.policy.database)).toBe(false);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("distinguishes manual settlement and owned PRs, stale workers and deliberate holds", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const f = yield* fixture(sql);

    f.initialize();
    yield* f.thread("owner");
    for (const id of ["auto", "manual", "created"]) {
      yield* f.thread(id, {
        settledAt: recent,
        settledOverride: "settled",
        pullRequests: [
          { source: "created", createdInThreadId: "created", snapshot: { state: "merged" } },
        ],
      });
      yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,command_type,status,result_sequence,accepted_at)
        VALUES (${id},'thread',${id},${id === "manual" ? "thread.settle" : "thread.auto-settle"},'accepted',1,${recent})`;
    }
    for (const id of ["busy", "old", "follow", "open"]) {
      yield* f.thread(id, {
        captainId: "owner",
        tags: id === "follow" ? ["action:review"] : [],
        pullRequests: id === "open" ? [{ snapshot: { state: "open" } }] : [],
      });
      yield* f.run(id, 1, iso(now - day - 1));
    }
    yield* f.run("busy", 2, recent, "queued");
    expect((yield* f.check()).issues).toEqual([
      { kind: "settlement", thread: "auto", count: 1 },
      { kind: "stale-worker", thread: "old", count: 1 },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "finds quiet unassigned work, missing owners and failed checks even when the mailbox is empty",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const f = yield* fixture(sql);
      f.initialize();
      const failed = { source: "created", snapshot: { state: "open", checksState: "failing" } };
      const cases = {
        owner: {},
        unassigned: { pullRequests: [failed] },
        owned: { captainId: "first", pullRequests: [failed, failed] },
        orphan: { tags: ["owner:old"] },
        running: {},
        departed: { handoff: { state: "departed" } },
        pinned: { pinnedAt: recent },
        held: { snoozedUntil: iso(now + day) },
        review: { tags: ["action:review"] },
        follow: {},
        archived: { pullRequests: [failed] },
        nested: { lineage: { relationshipToParent: "subagent" }, pullRequests: [failed] },
        chat: { lineage: { sideChat: true }, pullRequests: [failed] },
        step: { lineage: { workflowStep: true }, pullRequests: [failed] },
        personal: {
          createdBy: "user",
          pullRequests: [
            { ...failed, source: "stack-dismissed" },
            { ...failed, snapshot: { ...failed.snapshot, state: "merged" } },
          ],
        },
      };
      for (const [id, fields] of Object.entries(cases)) {
        yield* f.thread(id, { createdBy: "agent", ...fields });
        yield* f.run(id, 1, recent, id === "running" ? "running" : "completed");
      }
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${recent} WHERE thread_id='archived'`;
      const result = yield* f.check({
        ...f.policy,
        pilot: {
          ...f.policy.pilot,
          followUps: [{ thread: "follow", run: "follow1", action: "Decide" }],
        },
      });
      expect(result.issues).toHaveLength(4);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          { kind: "unassigned", thread: "unassigned", count: 1 },
          { kind: "missing-owner", thread: "orphan", count: 1 },
          { kind: "failed-ci", thread: "unassigned", count: 1 },
          { kind: "failed-ci", thread: "owned", count: 1 },
        ]),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "checks cached open PRs at first activation using the last week of accepted settlements",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const f = yield* fixture(sql);
      f.initialize();
      const old = iso(now - 8 * day);
      for (const id of ["manual", "auto", "old", "dismissed", "reopened"]) {
        yield* f.thread(id, {
          settledAt: id === "reopened" ? null : old,
          settledOverride: id === "reopened" ? "active" : "settled",
          pullRequests: [
            {
              source: id === "dismissed" ? "stack-dismissed" : "created",
              snapshot: { state: "open" },
            },
          ],
        });
        yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,command_type,status,result_sequence,accepted_at)
        VALUES (${id},'thread',${id},${id === "auto" ? "thread.auto-settle" : "thread.settle"},'accepted',1,${id === "old" ? old : recent})`;
      }
      const health = yield* checkCaptainHealth(sql, f.policy, now, now, new Map());
      expect(
        health.issues.toSorted((a, b) => String(a.thread).localeCompare(String(b.thread))),
      ).toEqual([
        { kind: "settled-open-pr", thread: "auto", count: 1 },
        { kind: "settled-open-pr", thread: "manual", count: 1 },
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "ignores expired grants, skipped notices and refused launches and follows handed-off mail and peer identity",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const f = yield* fixture(sql);
      f.initialize();
      yield* f.thread("owner");
      reserveLinkedLaunch(f.policy, "offline", "denied", "first", "pair")();
      reserveLinkedLaunch(f.policy, "peer", "outstanding", "first", "pair");
      transaction(f.policy, (db) => {
        db.exec(`
        INSERT INTO planner_note VALUES(1,'sender','project','run','note','old','private');
        INSERT INTO mail(id,recipient,kind,posted,state,available) VALUES('note/1','old','note',0,'open',0),('offer/a','old','offer',0,'open',0);
        INSERT INTO objective(id,lead,until_at,state) VALUES ('a','old',10,'offered')`);
        for (const status of ["delivered", "delivered", "skipped", "skipped"])
          db.prepare(
            "INSERT INTO notice(at,recipient,items,status,run) VALUES(?,'old','[\"note/1\",\"offer/a\"]',?,'r')",
          ).run(now / 1000 - 500, status);
      });
      const good = new Map([[encode(["peer", "pair"]), now]]);
      expect(yield* f.check(f.policy, good)).toMatchObject({ notices: 2, issues: [] });
      transaction(f.policy, (db) =>
        db.prepare("UPDATE notice SET status='delivered' WHERE id=3").run(),
      );
      // An upgraded reader may be first to see the old, still unmodified inbox.
      transaction(f.policy, (db) => db.exec("DROP VIEW IF EXISTS captain_inbox_v3"));
      expect(
        (yield* f.check(f.policy, new Map([[encode(["peer", "old-pair"]), now]]))).issues,
      ).toEqual([
        { kind: "offline", thread: "owner", count: 1 },
        { kind: "unread", thread: "owner", count: 1 },
      ]);
      transaction(f.policy, (db) =>
        db.prepare("UPDATE notice SET status='uncertain' WHERE id=3").run(),
      );
      expect((yield* f.check(f.policy, good)).issues).toEqual([
        { kind: "uncertain", thread: "owner", count: 1 },
      ]);
      transaction(f.policy, (db) =>
        db.exec(`
          INSERT INTO ci_alert VALUES(1,'local','worker','pr','old',1);
          INSERT INTO mail(id,recipient,kind,posted,state,available) VALUES('ci/1','old','ci',0,'open',0);
          UPDATE notice SET items='["ci/1"]'`),
      );
      expect((yield* f.check(f.policy, good)).issues).toEqual([
        { kind: "uncertain", thread: "owner", count: 1 },
      ]);
      transaction(f.policy, (db) => db.exec("UPDATE ci_alert SET active=0"));
      expect((yield* f.check(f.policy, good)).issues).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("matches a linked run only against its original pairing, worker and ticket", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const f = yield* fixture(sql);
    f.initialize();
    yield* f.thread("owner");
    reserveLinkedLaunch(f.policy, "home", "ticket", "first", "pair");
    const result = {
      captain: "first",
      worker: "worker",
      run: "done",
      status: "completed",
      ticket: "ticket",
      seenAt: now - 300_000,
    };
    const pair = encode(["home", "pair"]);
    const check = () =>
      checkCaptainHealth(
        sql,
        f.policy,
        now,
        since,
        new Map([[pair, now]]),
        new Map([
          [
            pair,
            [
              result,
              { ...result, run: "new", seenAt: now },
              { ...result, ticket: "wrong" },
              { ...result, captain: "owner" },
            ],
          ],
          [encode(["home", "former"]), [{ ...result, run: "other" }]],
        ]),
      );
    expect((yield* check()).issues).toEqual([
      { kind: "missing-result", thread: "owner", count: 1 },
    ]);
    deliverWorkerResults(
      f.policy,
      [{ ...result, remote: { environment: "home", ticket: "ticket", pairedAt: "pair" } }],
      now / 1000,
    );
    expect(yield* check()).toMatchObject({ workers: 1, results: 1, issues: [] });
    transaction(f.policy, (db) => db.exec("DELETE FROM linked_result"));
    expect((yield* check()).issues).toEqual([
      { kind: "missing-result", thread: "owner", count: 1 },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("treats a settled captain with open workers as unavailable until reopened", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const f = yield* fixture(sql);
    f.initialize();
    yield* f.thread("owner", { settledAt: recent, settledOverride: "settled" });
    yield* f.thread("worker", { captainId: "first" });
    expect(yield* f.check()).toMatchObject({
      planners: 0,
      workers: 1,
      issues: [{ kind: "missing-owner", thread: "worker", count: 1 }],
    });
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='owner'`;
    expect(yield* f.check()).toMatchObject({ planners: 1, workers: 1, issues: [] });
    yield* f.run("owner", 1, recent, "failed");
    expect(yield* f.check()).toMatchObject({
      planners: 0,
      issues: [{ kind: "missing-owner", thread: "worker" }],
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "uses the last accepted settlement command for agent-created workers and PR reviewers",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const f = yield* fixture(sql);
      f.initialize();
      yield* f.thread("owner");
      for (const id of ["auto-worker", "manual-worker", "review", "native"]) {
        yield* f.thread(id, {
          createdBy: "agent",
          settledAt: recent,
          settledOverride: "settled",
          ...(id.endsWith("worker") ? { captainId: "owner", tags: ["owner:current"] } : {}),
          ...(id === "review"
            ? { pullRequests: [{ source: "linked", snapshot: { state: "merged" } }] }
            : {}),
        });
        yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,command_type,status,result_sequence,accepted_at)
      VALUES (${id},'thread',${id},'thread.auto-settle','accepted',1,${recent})`;
      }
      yield* sql`INSERT INTO orchestration_command_receipts(command_id,aggregate_kind,aggregate_id,command_type,status,result_sequence,accepted_at)
    VALUES ('reopen','thread','manual-worker','thread.unsettle','accepted',2,${recent}),
    ('manual','thread','manual-worker','thread.settle','accepted',3,${recent})`;
      expect((yield* f.check()).issues).toEqual([
        { kind: "settlement", thread: "auto-worker", count: 1 },
        { kind: "settlement", thread: "review", count: 1 },
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "uses one local Monday slot, even after a crash, and sends only counts and categories",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const f = yield* fixture(sql);
      f.initialize();
      yield* f.thread("SECRET-ID");
      yield* f.thread("owner");
      const store = { path: f.policy.database + ".health", env: f.policy.env };
      const clock = auditWeek(now);
      expect(auditWeek(clock.start - 1).key).not.toBe(clock.key);
      expect(auditWeek(clock.start).key).toBe(clock.key);
      const local = DateTime.toDateUtc(DateTime.makeUnsafe(clock.start));
      expect([local.getDay(), local.getHours(), local.getMinutes()]).toEqual([1, 9, 0]);
      const check = (at: number, reporting = true) =>
        sampleHealth(
          sql,
          store.path,
          store.env,
          f.policy.database,
          f.policy.pilot,
          at,
          peerHealth(),
          reporting,
        );
      const first = yield* check(clock.start - 2 * hour);
      expect(reserveAudit(store, first, clock.start - 1).state).toBe("skip");
      const report = { thread: "SECRET-ID", section: "managed", reason: "personal" };
      for (const n of [1, 2])
        expect(yield* placementReport(sql, store.path, store.env, report, clock.start - n)).toBe(1);
      const health = yield* check(clock.start);
      const reservation = reserveAudit(store, health, clock.start);
      expect(reservation).toMatchObject({
        state: "run",
        evidence: {
          samples: 2,
          feedback: 1,
          placements: [{ section: "managed", reason: "personal", reports: 1 }],
        },
      });
      expect(encode(reservation)).not.toContain("SECRET");
      expect(encode(reservation)).not.toContain("private");
      expect(reserveAudit(store, health, clock.start).state).toBe("failed");
      completeAudit(store, clock.key, true, clock.start);
      expect(reserveAudit(store, health, clock.start + hour).state).toBe("skip");
      expect(() => journal(store.path, "other", () => 0)).toThrow();
      pauseObservation(store.path, store.env);
      expect((yield* check(now)).since).toBe(now);
      yield* check(now + hour, false);
      const later = yield* check(now + 29 * day);
      expect(reserveAudit(store, later, now + 29 * day).state).toBe("skip");

      expect(later.feedback).toBe(0);
      expect(
        journal(
          store.path,
          store.env,
          (db) => db.prepare("SELECT count(*) n FROM samples").get()?.n,
        ),
      ).toBe(1);
      const next = auditWeek(now + 36 * day).start + hour;
      expect(reserveAudit(store, yield* check(next), next).state).toBe("run");
    }).pipe(Effect.provide(layerTest)),
);
