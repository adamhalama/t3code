// fork: local, read-only snapshot. No token, RPC, message body or model invocation.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const [flag, home, ...extra] = process.argv.slice(2);
if (flag !== "--base-dir" || !home || extra.length) throw Error("Expected --base-dir <T3 home>");
const root = NodePath.resolve(home, "userdata");
const file = NodePath.join(root, "settings.json");
const policy = NodeFS.existsSync(file)
  ? JSON.parse(NodeFS.readFileSync(file, "utf8")).captainPilot
  : undefined;
const rows = policy?.roster ?? [];
const text = (value) =>
  String(value ?? "—")
    .replace(/[\r\n\t]/g, " ")
    .replace(/[<>|[\]*_`\\]/g, (c) => "\\" + c);
function section(title, entries) {
  console.log("\n## " + title + "\n");
  for (const entry of entries) console.log("- " + entry.map(text).join(" · "));
  if (!entries.length) console.log("None");
}
function read(name, fn) {
  const db = new NodeSqlite.DatabaseSync(name, { readOnly: true, timeout: 500 });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    return fn(db);
  } finally {
    db.close();
  }
}
console.log(
  "# Captain report\n\n" + new Date().toISOString() + " · " + text(policy?.mode ?? "off"),
);
const threads = read(NodePath.join(root, "statev2.sqlite"), (db) =>
  db
    .prepare(`
 select thread_id,project_id,title,archived_at,deleted_at,json_extract(payload_json,'$.settledAt') settled,
 json_extract(payload_json,'$.captainId') captain,json_extract(payload_json,'$.tags') tags
 from orchestration_v2_projection_threads where json_extract(payload_json,'$.captainId') is not null
 or thread_id in (select value from json_each(?)) order by created_at`)
    .all(JSON.stringify(rows.map((r) => r.captain))),
);
const state = (t) =>
  !t
    ? "missing"
    : t.deleted_at
      ? "deleted"
      : t.archived_at
        ? "archived"
        : t.settled
          ? "settled"
          : "open";
section(
  "Roster",
  rows.map((r) => {
    const t = threads.find((t) => t.thread_id === r.captain && t.project_id === r.project);
    return [r.name, t?.title, state(t)];
  }),
);
section(
  "Workers",
  threads
    .filter((t) => t.captain)
    .map((t) => [
      t.title,
      rows.find(
        (r) =>
          (r.captain === t.captain || r.predecessors?.some((old) => old.captain === t.captain)) &&
          (r.project === t.project_id || JSON.parse(t.tags ?? "[]").includes("captain:return")),
      )?.name ?? "unassigned",
      state(t),
      JSON.parse(t.tags ?? "[]").join(", "),
    ]),
);
section(
  "Reviewed settlements",
  read(NodePath.join(root, "statev2.sqlite"), (db) =>
    db
      .prepare(`select thread_id, json_extract(payload_json,'$.captainReview') review
      from orchestration_v2_projection_threads
      where deleted_at is null and json_extract(payload_json,'$.settledAt') is not null
        and json_extract(payload_json,'$.captainReview') is not null order by updated_at desc`)
      .all()
      .map(({ thread_id, review }) => {
        const r = JSON.parse(review);
        return [r.at, thread_id, r.runId, r.environmentId, r.threadId, r.reason];
      }),
  ),
);
const path = file + ".captains.sqlite";
if (!NodeFS.existsSync(path)) console.log("\nMailbox has not been initialized.");
else
  read(path, (db) => {
    if (
      db.prepare("select environment from binding").get()?.environment !==
      NodeFS.readFileSync(NodePath.join(root, "environment-id"), "utf8").trim()
    )
      throw Error("Mailbox belongs to another machine");
    const now = Date.now() / 1000;
    const enabled = policy?.mode === "active" && policy.mailbox && policy.reminders;
    const holds = db
      .prepare(
        "select topic,id,state from request where state in ('pending','answered') and (objective is null or exists(select 1 from objective o where o.id=request.objective and o.state='active' and (o.until_at is null or o.until_at>?))) union all select topic,id,state from objective where state in ('active','offered') and (until_at is null or until_at>?)",
      )
      .all(now, now);
    section(
      "Open dependencies",
      holds.map((r) => [r.topic, r.id, r.state]),
    );
    section(
      "Published results",
      db
        .prepare("select name,state,digest from topic where worker is not null")
        .all()
        .map((r) => [r.name, r.state, r.digest]),
    );
    const view = db.prepare("select 1 from sqlite_master where type='view' and name=?");
    const inbox =
      ["captain_inbox_v3", "captain_inbox_v2", "captain_inbox"].find((name) => view.get(name)) ??
      "authorized_mail";
    section(
      "Mail",
      db
        .prepare(`select m.*,a.until_at,a.id authorized,
 (select count(*) from notice n,json_each(n.items) j where j.value=m.id and n.status!='skipped') attempts
 from mail m left join ${inbox} a on a.id=m.id order by m.posted`)
        .all()
        .map((r) => {
          const info =
            r.state === "claimed" && r.deadline <= now
              ? "expired claim"
              : r.state === "claimed" &&
                  (!r.authorized || (r.until_at !== null && r.until_at <= now))
                ? "expired grant"
                : r.state !== "open"
                  ? r.state
                  : !r.authorized || (r.until_at !== null && r.until_at <= now)
                    ? "expired or cancelled"
                    : !rows.some(
                          (c) =>
                            c.name === r.recipient ||
                            c.predecessors?.some((old) => old.name === r.recipient),
                        )
                      ? "recipient removed"
                      : !enabled
                        ? "reminders off"
                        : r.attempts >= 3
                          ? "budget exhausted"
                          : r.posted + 60 > now || r.available + 60 > now
                            ? "waiting"
                            : "subject to live idle and cooldown checks";
          return [r.recipient, r.id, info, r.claims + " pickups", r.attempts + " attempts"];
        }),
    );
    const when = (s) => new Date(s * 1000).toISOString();
    section(
      "Reminder attempts",
      db
        .prepare("select * from notice order by id desc limit 50")
        .all()
        .map((n) => [when(n.at), n.recipient, n.status, JSON.parse(n.items).join(", ")]),
    );
    section(
      "Latest receipts",
      db
        .prepare("select * from event order by seq desc limit 100")
        .all()
        .map((e) => [when(e.at), e.actor, e.kind, e.item]),
    );
  });
console.log(
  "\nEach database was read separately. A queued reminder does not prove pickup. Only the server can decide whether a live turn may be started or settled.",
);
