// ── Serendipity sync upserts (UPSERT_ATTENDEE, UPSERT_HOST, UPSERT_EVENT in serendipity/luma.ts) ──
// The Luma cron re-sends every event, host and guest 4 times a day, and D1 bills a
// rewrite of an identical row. These run the shipped SQL on real SQLite over
// the real migrations: an unchanged row writes nothing, every real change still
// lands, and the tables end up as the unconditional upserts left them.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { assert, test } from "./contract-shared.ts";
import { UPSERT_ATTENDEE, UPSERT_EVENT, UPSERT_HOST } from "../../serendipity/luma.ts";

const MIGRATIONS = new URL("../../serendipity/migrations/", import.meta.url);

// The bind order of UPSERT_ATTENDEE after `id`. Every column but email updates.
const COLUMNS = [
  "name",
  "email",
  "avatar_url",
  "bio_short",
  "website",
  "twitter_handle",
  "linkedin_handle",
  "instagram_handle",
  "tiktok_handle",
  "youtube_handle",
] as const;
const UPDATED = COLUMNS.filter((c) => c !== "email");
const NULLABLE = UPDATED.filter((c) => c !== "name");
type Person = Record<(typeof COLUMNS)[number], string | null>;

const ADA: Person = {
  name: "Ada",
  email: "ada@example.com",
  avatar_url: "https://example.com/ada.png",
  bio_short: "Engines",
  website: "https://example.com",
  twitter_handle: "ada_x",
  linkedin_handle: "ada_li",
  instagram_handle: "ada_ig",
  tiktok_handle: "ada_tt",
  youtube_handle: "ada_yt",
};

function pool() {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS).sort()) db.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
  db.exec("INSERT INTO events (id, name) VALUES ('e0', 'Event 0'), ('e1', 'Event 1')");
  return db;
}

const upsertPerson = (db: DatabaseSync, id: string, person: Person, sql = UPSERT_ATTENDEE) =>
  Number(db.prepare(sql).run(id, ...COLUMNS.map((c) => person[c])).changes);
const upsertHost = (db: DatabaseSync, event: string, id: string, sql = UPSERT_HOST) => Number(db.prepare(sql).run(event, id).changes);

test("an unchanged attendee writes nothing, with every column filled or null", () => {
  const db = pool();
  const bare: Person = { ...ADA, ...Object.fromEntries(NULLABLE.map((c) => [c, null])) };
  assert.equal(upsertPerson(db, "ada", ADA), 1);
  assert.equal(upsertPerson(db, "ada", ADA), 0);
  assert.equal(upsertPerson(db, "bare", bare), 1);
  assert.equal(upsertPerson(db, "bare", bare), 0);
});

test("each updated column changed alone still writes, to and from null", () => {
  const db = pool();
  const read = (column: string) => db.prepare(`SELECT ${column} AS v FROM attendees WHERE id = 'ada'`).get()?.v;
  upsertPerson(db, "ada", ADA);
  assert.equal(UPDATED.length, 9);
  for (const column of UPDATED) {
    const values = column === "name" ? ["changed", ADA.name] : ["changed", null, ADA[column]];
    for (const value of values) {
      assert.equal(upsertPerson(db, "ada", { ...ADA, [column]: value }), 1, `${column} to ${value}`);
      assert.equal(read(column), value);
    }
  }
});

test("a refresh keeps the stored email and first_seen_at", () => {
  const db = pool();
  upsertPerson(db, "ada", ADA);
  db.exec("UPDATE attendees SET first_seen_at = '2026-01-02 03:04:05'");
  assert.equal(upsertPerson(db, "ada", { ...ADA, email: "new@example.com" }), 0);
  assert.equal(upsertPerson(db, "ada", { ...ADA, email: null, name: "Ada L" }), 1);
  assert.deepEqual(
    { ...db.prepare("SELECT name, email, first_seen_at FROM attendees").get() },
    { name: "Ada L", email: "ada@example.com", first_seen_at: "2026-01-02 03:04:05" },
  );
});

test("an unchanged host writes nothing, and a guest becomes a host", () => {
  const db = pool();
  const isHost = () => db.prepare("SELECT is_host FROM event_attendees").get()?.is_host;
  upsertPerson(db, "ada", ADA);
  db.exec("INSERT INTO event_attendees (event_id, attendee_id) VALUES ('e0', 'ada')");
  assert.equal(isHost(), 0);
  assert.equal(upsertHost(db, "e0", "ada"), 1);
  assert.equal(isHost(), 1);
  assert.equal(upsertHost(db, "e0", "ada"), 0);
});

// The reference: both upserts as they stood on 2026-12-26, before the WHERE.
const OLD_ATTENDEE = `INSERT INTO attendees (id,name,email,avatar_url,bio_short,website,twitter_handle,linkedin_handle,instagram_handle,tiktok_handle,youtube_handle,first_seen_at,times_seen)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,datetime('now'),1)
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,avatar_url=excluded.avatar_url,bio_short=excluded.bio_short,website=excluded.website,
   twitter_handle=excluded.twitter_handle,linkedin_handle=excluded.linkedin_handle,instagram_handle=excluded.instagram_handle,
   tiktok_handle=excluded.tiktok_handle,youtube_handle=excluded.youtube_handle`;
const OLD_HOST = "INSERT INTO event_attendees (event_id,attendee_id,is_host) VALUES (?,?,1) ON CONFLICT(event_id,attendee_id) DO UPDATE SET is_host=1";

test("the skipping upserts leave the same tables as the unconditional ones", () => {
  let state = 20261226;
  const draw = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % n;
  };
  const oldDb = pool();
  const newDb = pool();
  const sent = new Map<string, Person>();
  const writes = { old: 0, new: 0 };
  for (let i = 0; i < 600; i++) {
    const id = `p${draw(4)}`;
    // About half the upserts re-send the person's last row, as the cron does.
    let person = sent.get(id);
    if (!person || draw(2)) {
      person = { ...ADA, email: [null, "a@example.com"][draw(2)], name: `N${draw(2)}` };
      person[NULLABLE[draw(NULLABLE.length)]] = [null, "", "v"][draw(3)];
      sent.set(id, person);
    }
    writes.old += upsertPerson(oldDb, id, person, OLD_ATTENDEE);
    writes.new += upsertPerson(newDb, id, person);
    const event = `e${draw(2)}`;
    if (draw(2)) {
      for (const db of [oldDb, newDb]) db.prepare("INSERT OR IGNORE INTO event_attendees (event_id, attendee_id) VALUES (?, ?)").run(event, id);
    } else {
      writes.old += upsertHost(oldDb, event, id, OLD_HOST);
      writes.new += upsertHost(newDb, event, id);
    }
  }
  const dump = (db: DatabaseSync) => [
    // first_seen_at is the wall clock at insert, so the two pools may straddle a second.
    db.prepare(`SELECT id, ${COLUMNS.join(", ")}, times_seen FROM attendees ORDER BY id`).all(),
    db.prepare("SELECT * FROM event_attendees ORDER BY event_id, attendee_id").all(),
  ];
  assert.deepEqual(dump(newDb), dump(oldDb));
  assert.equal(dump(newDb)[0].length, 4);
  assert.deepEqual(writes, { old: 901, new: 304 });
});

// The bind order of UPSERT_EVENT after `id`.
const EVENT_COLUMNS = [
  "name",
  "description",
  "start_at",
  "end_at",
  "location",
  "cover_url",
  "url",
  "geo_latitude",
  "geo_longitude",
  "ticket_key",
  "user_status",
] as const;
type LumaEvent = Record<(typeof EVENT_COLUMNS)[number], string | number | null>;

const LAUNCH: LumaEvent = {
  name: "Launch",
  description: null,
  start_at: "2026-12-30T18:00:00.000Z",
  end_at: "2026-12-30T20:00:00.000Z",
  location: "1 Broadway",
  cover_url: "https://example.com/cover.png",
  url: "https://lu.ma/launch",
  geo_latitude: 40,
  geo_longitude: -74.5,
  ticket_key: null,
  user_status: "unknown",
};

const upsertEvent = (db: DatabaseSync, id: string, event: LumaEvent, sql = UPSERT_EVENT) =>
  Number(db.prepare(sql).run(id, ...EVENT_COLUMNS.map((c) => event[c])).changes);

test("an unchanged event writes nothing and keeps its synced_at; a change moves both", () => {
  const db = pool();
  const syncedAt = () => db.prepare("SELECT synced_at FROM events WHERE id = 'launch'").get()?.synced_at;
  assert.equal(upsertEvent(db, "launch", LAUNCH), 1);
  db.exec("UPDATE events SET synced_at = '2026-01-02 03:04:05'");
  assert.equal(upsertEvent(db, "launch", LAUNCH), 0);
  assert.equal(syncedAt(), "2026-01-02 03:04:05");
  assert.equal(upsertEvent(db, "launch", { ...LAUNCH, name: "Relaunch" }), 1);
  assert.notEqual(syncedAt(), "2026-01-02 03:04:05");
});

test("each event column changed alone still writes", () => {
  const db = pool();
  const read = (column: string) => db.prepare(`SELECT ${column} AS v FROM events WHERE id = 'launch'`).get()?.v;
  upsertEvent(db, "launch", LAUNCH);
  const changes: Partial<Record<keyof LumaEvent, (string | number | null)[]>> = {
    name: ["Relaunch"],
    description: ["Doors at 6", "Doors at 7"],
    start_at: [null, "2026-12-31T18:00:00.000Z"],
    end_at: [null, "2026-12-31T20:00:00.000Z"],
    location: [null, "2 Broadway"],
    cover_url: [null, "https://example.com/new.png"],
    url: [null, "https://lu.ma/moved"],
    geo_latitude: [null, 41],
    geo_longitude: [null, -73.5],
    ticket_key: ["tk-1"],
    user_status: ["waitlisted", "pending", "invited", "going"],
  };
  assert.deepEqual(Object.keys(changes), [...EVENT_COLUMNS]);
  const event = { ...LAUNCH };
  for (const column of EVENT_COLUMNS) {
    for (const value of changes[column] ?? []) {
      event[column] = value;
      assert.equal(upsertEvent(db, "launch", event), 1, `${column} to ${value}`);
      assert.equal(read(column), value);
    }
  }
});

test("a description, ticket key or status the merge keeps is no write", () => {
  const db = pool();
  upsertEvent(db, "launch", { ...LAUNCH, description: "Doors at 6", ticket_key: "tk-1", user_status: "going" });
  assert.equal(upsertEvent(db, "launch", { ...LAUNCH, description: null, ticket_key: null, user_status: "invited" }), 0);
  assert.equal(upsertEvent(db, "launch", { ...LAUNCH, description: null, ticket_key: "tk-2", user_status: "declined" }), 0);
  assert.deepEqual(
    { ...db.prepare("SELECT description, ticket_key, user_status FROM events WHERE id = 'launch'").get() },
    { description: "Doors at 6", ticket_key: "tk-1", user_status: "going" },
  );
});

// The reference: the event upsert as it stood on 2026-12-26, before the WHERE.
const OLD_EVENT = `INSERT INTO events (id,name,description,start_at,end_at,location,cover_url,url,geo_latitude,geo_longitude,ticket_key,user_status,synced_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
 ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=COALESCE(excluded.description,events.description),start_at=excluded.start_at,end_at=excluded.end_at,
   location=excluded.location,cover_url=excluded.cover_url,url=excluded.url,geo_latitude=excluded.geo_latitude,geo_longitude=excluded.geo_longitude,
   ticket_key=COALESCE(events.ticket_key,excluded.ticket_key),
   user_status=CASE WHEN events.user_status='going' OR excluded.user_status='going' THEN 'going'
     WHEN events.user_status='invited' OR excluded.user_status='invited' THEN 'invited'
     WHEN events.user_status='pending' OR excluded.user_status='pending' THEN 'pending'
     WHEN events.user_status='waitlisted' OR excluded.user_status='waitlisted' THEN 'waitlisted' ELSE excluded.user_status END,
   synced_at=datetime('now')`;

test("the skipping event upsert leaves the same table as the unconditional one", () => {
  let state = 20261226;
  const draw = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % n;
  };
  const oldDb = pool();
  const newDb = pool();
  const statuses = ["unknown", "declined", "waitlisted", "pending", "invited", "going"];
  const writes = { old: 0, new: 0 };
  for (let i = 0; i < 600; i++) {
    // 60 events of 10 upserts each, so the sticky statuses don't all settle on "going" early.
    const id = `evt-${Math.floor(i / 10)}`;
    const event = { ...LAUNCH, user_status: statuses[draw(draw(6) + 1)] };
    event.name = `N${draw(2)}`;
    event.description = [null, null, "a", "b"][draw(4)];
    event.ticket_key = [null, "tk-1", "tk-2"][draw(3)];
    event.geo_latitude = [null, 40, 40.5][draw(3)];
    event.location = [null, "", "1 Broadway"][draw(3)];
    for (let sent = 0; sent < 2; sent++) {
      writes.old += upsertEvent(oldDb, id, event, OLD_EVENT);
      writes.new += upsertEvent(newDb, id, event);
    }
  }
  // synced_at is the one column meant to differ.
  const dump = (db: DatabaseSync) => db.prepare(`SELECT id, ${EVENT_COLUMNS.join(", ")} FROM events ORDER BY id`).all();
  assert.deepEqual(dump(newDb), dump(oldDb));
  assert.equal(dump(newDb).length, 62);
  assert.deepEqual(writes, { old: 1200, new: 583 });
});
