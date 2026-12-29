import type * as NodeSqlite from "node:sqlite";
import type { CaptainPilot } from "@t3tools/contracts/threadTags";

export function bootstrap(db: NodeSqlite.DatabaseSync, config: CaptainPilot, environment: string) {
  db.exec(`
      create table if not exists captain(name text primary key, project text, tid text unique, remit text);
      create table if not exists topic(name text primary key, owner text, state text default 'open',
          worker text, digest text, product blob, output text, pin text, run_id text);
      create table if not exists binding(environment text primary key);

      create table if not exists follow(who text, topic text, until_at real, primary key(who,topic));
      create table if not exists objective(id text primary key, lead text, topic text, goal text, until_at real, state text);
      create table if not exists request(id text primary key, sender text, recipient text, topic text,
          objective text, question text, state text, reply text, evidence text);
      create table if not exists mail(id text primary key, recipient text, kind text, posted real,
          state text, available real, deadline real, claims integer default 0, notice integer);
      create table if not exists event(seq integer primary key, at real, actor text, kind text, item text, detail text);
      create table if not exists notice(id integer primary key, at real, recipient text, items text, status text, run text);
      -- Both native pickup and the local evidence helper must check access at time of use.
      create view if not exists authorized_mail as
        select m.*, o.until_at from mail m join objective o on m.id='offer/'||o.id
          where m.recipient=o.lead and o.state='offered'
        union all
        select m.*, o.until_at from mail m join request r on
          (m.id='ask/'||r.id and m.recipient=r.recipient and r.state='pending') or
          (m.id='reply/'||r.id and m.recipient=r.sender and r.state='answered')
          left join objective o on o.id=r.objective and o.lead=r.sender and o.topic=r.topic
          where r.objective is null or o.state='active';
      create table if not exists linked_launch(environment text, ticket text, captain text not null,
        paired_at text not null, worker text, primary key(environment,ticket), unique(environment,worker));
      create table if not exists linked_attempts(environment text, ticket text, possible integer not null,
        primary key(environment,ticket));
      create table if not exists linked_closed(environment text, ticket text, primary key(environment,ticket));
      create table if not exists linked_result(id text primary key, environment text not null, worker text not null);
      create table if not exists worker_result(id text primary key, recipient text not null,
        worker text not null, run text not null, status text not null, unique(worker,run));
      create view if not exists captain_inbox as
        select * from authorized_mail
        union all
        select m.*, null as until_at from mail m join worker_result r
          on m.id='result/'||r.id and m.recipient=r.recipient and m.kind='result';
      create table if not exists planner_note(id integer primary key, sender text not null,
        project text not null, run text not null, request text not null, recipient text not null,
        body text not null, unique(sender,request));
      -- Keep the old view usable by a downgraded server, which cannot decode notes.
      create view if not exists captain_inbox_v2 as
        select * from captain_inbox
        union all
        select m.*, null as until_at from mail m join planner_note n
          on m.id='note/'||n.id and m.recipient=n.recipient and m.kind='note';
      -- A failure has a separate lifetime from the worker run. Retain the
      -- receipt after acknowledgement, until a fresh snapshot clears it.
      create table if not exists ci_alert(id integer primary key, environment text not null,
        worker text not null, pr text not null, recipient text not null, active integer not null);
      create unique index if not exists ci_active on ci_alert(environment,worker,pr) where active=1;
      create view if not exists captain_inbox_v3 as
        select * from captain_inbox_v2
        union all
        select m.*, null as until_at from mail m join ci_alert a
          on m.id='ci/'||a.id and m.recipient=a.recipient and m.kind='ci' and a.active=1;
      create trigger if not exists immutable_update before update on event begin select raise(abort,'immutable receipt'); end;
      create trigger if not exists immutable_delete before delete on event begin select raise(abort,'immutable receipt'); end;
      create trigger if not exists permanent before update of owner on topic begin select raise(abort,'owner is fixed'); end;
      create trigger if not exists evidence before update of digest,product,output,pin,worker,run_id on topic
          when old.digest is not null begin select raise(abort,'immutable product'); end;


    create unique index if not exists published_run on topic(worker,run_id);
  `);
  db.prepare(
    "INSERT INTO binding(environment) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM binding)",
  ).run(environment);
  const existing = new Set(
    db
      .prepare("SELECT name FROM captain")
      .all()
      .map((row) => row.name),
  );
  for (const row of config.roster) {
    if (existing.has(row.name)) continue;
    // Removed handles remain reserved. A replacement must choose a fresh name.
    db.prepare("INSERT OR IGNORE INTO captain(name,project,tid) VALUES(?,?,?)").run(
      row.name,
      row.project,
      row.captain,
    );
    db.prepare("INSERT OR IGNORE INTO topic(name,owner,digest) VALUES(?,?,?)").run(
      row.name,
      row.name,
      "direct:" + row.captain,
    );
  }
}

export function expire(db: NodeSqlite.DatabaseSync, now: number) {
  for (const row of db
    .prepare("SELECT id FROM objective WHERE state IN ('active','offered') AND until_at<=?")
    .all(now)) {
    endGrant(db, String(row.id), "expired", now);
  }
  db.prepare(
    "UPDATE mail SET state='open',available=deadline,deadline=NULL WHERE state='claimed' AND deadline<=?",
  ).run(now);
}
export function endGrant(db: NodeSqlite.DatabaseSync, id: string, state: string, now: number) {
  db.prepare("UPDATE objective SET state=? WHERE id=?").run(state, id);
  db.prepare(
    "UPDATE mail SET state='cancelled' WHERE state IN ('claimed','open') AND (id='offer/'||? OR id IN (SELECT 'ask/'||id FROM request WHERE objective=? UNION SELECT 'reply/'||id FROM request WHERE objective=?))",
  ).run(id, id, id);
  db.prepare(
    "UPDATE request SET state='cancelled' WHERE objective=? AND state IN ('pending','answered')",
  ).run(id);
  db.prepare("INSERT INTO event(at,actor,kind,item,detail) VALUES(?, 'Mailbox', ?, ?, '')").run(
    now,
    state,
    id,
  );
}
