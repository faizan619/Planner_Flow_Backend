import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { api, sql, startServer, stopServer, verifiedUser } from "./helpers/server.mjs";

before(startServer, { timeout: 240_000 });
after(stopServer);

const sync = (token, cursor, changes = {}) => api("POST", "/api/v1/sync", { token, body: { cursor, changes } });

const habit = (overrides = {}) => ({
  id: randomUUID(),
  title: "Read 5 pages",
  sortOrder: 0,
  startedOn: "2026-10-12",
  archivedOn: null,
  updatedAt: Date.now(),
  deletedAt: null,
  ...overrides,
});

const mark = (habitId, date, status = "done", overrides = {}) => ({
  id: `${habitId}_${date}`,
  habitId,
  date,
  status,
  updatedAt: Date.now(),
  deletedAt: null,
  ...overrides,
});

describe("sync", () => {
  test("needs a signed-in user", async () => {
    assert.equal((await api("POST", "/api/v1/sync", { body: { cursor: 0, changes: {} } })).status, 401);
  });

  test("pushes records and pulls them back with a cursor", async () => {
    const { accessToken } = await verifiedUser("sync-basic");
    const h = habit();
    const week = { id: "2026-10-12", motivation: "Small steps every day", updatedAt: Date.now(), deletedAt: null };
    const task = {
      id: randomUUID(),
      weekStart: "2026-10-12",
      title: "Finish the portfolio hosting",
      done: false,
      carriedFromId: null,
      carriedToId: null,
      sortOrder: 0,
      updatedAt: Date.now(),
      deletedAt: null,
    };

    const first = await sync(accessToken, 0, {
      habits: [h],
      weeks: [week],
      weeklyTasks: [task],
      habitMarks: [mark(h.id, "2026-10-12"), mark(h.id, "2026-10-13", "missed")],
    });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.rejected, []);
    assert.equal(first.body.cursor, 5);
    assert.equal(first.body.changes.habits[0].title, "Read 5 pages");
    assert.equal(first.body.changes.weeks[0].motivation, "Small steps every day");
    assert.equal(first.body.changes.weeklyTasks[0].done, false);
    assert.equal(first.body.changes.habitMarks.length, 2);
    assert.equal(first.body.changes.habitMarks[0].date, "2026-10-12", "dates stay calendar days");

    const nothingNew = await sync(accessToken, first.body.cursor);
    assert.equal(nothingNew.body.cursor, 5);
    assert.equal(nothingNew.body.changes.habits.length, 0);

    const done = await sync(accessToken, 5, { weeklyTasks: [{ ...task, done: true, updatedAt: task.updatedAt + 1 }] });
    assert.equal(done.body.cursor, 6);
    assert.equal(done.body.changes.weeklyTasks.length, 1, "only the changed record comes back");
    assert.equal(done.body.changes.weeklyTasks[0].done, true);
  });

  test("last write wins: an older edit doesn't overwrite a newer one", async () => {
    const { accessToken } = await verifiedUser("sync-lww");
    const h = habit({ title: "Workout", updatedAt: 2_000 });
    await sync(accessToken, 0, { habits: [h] });

    const stale = await sync(accessToken, 0, { habits: [{ ...h, title: "Old title", updatedAt: 1_000 }] });
    assert.equal(stale.body.changes.habits[0].title, "Workout");

    const newer = await sync(accessToken, 0, { habits: [{ ...h, title: "Gym", updatedAt: 3_000 }] });
    assert.equal(newer.body.changes.habits[0].title, "Gym");
  });

  test("a clock far in the future can't make an edit unbeatable", async () => {
    const { accessToken } = await verifiedUser("sync-clock");
    const h = habit({ title: "Future", updatedAt: Date.now() + 365 * 86_400_000 });
    const res = await sync(accessToken, 0, { habits: [h] });
    assert.ok(res.body.changes.habits[0].updatedAt <= Date.now() + 61_000);
  });

  test("deletions sync as tombstones", async () => {
    const { accessToken } = await verifiedUser("sync-delete");
    const h = habit({ updatedAt: 1_000 });
    const created = await sync(accessToken, 0, { habits: [h] });
    const deleted = await sync(accessToken, created.body.cursor, {
      habits: [{ ...h, deletedAt: 2_000, updatedAt: 2_000 }],
    });
    assert.equal(deleted.body.changes.habits[0].deletedAt, 2_000);
  });

  test("users never see or change each other's records (IDOR)", async () => {
    const alice = await verifiedUser("sync-alice");
    const bob = await verifiedUser("sync-bob");
    const h = habit({ title: "Alice's habit", updatedAt: 1_000 });
    await sync(alice.accessToken, 0, { habits: [h], habitMarks: [mark(h.id, "2026-10-12")] });

    // Bob reuses Alice's habit id with a newer timestamp and marks her habit.
    const attack = await sync(bob.accessToken, 0, {
      habits: [{ ...h, title: "Hacked", updatedAt: 9_000 }],
      habitMarks: [mark(h.id, "2026-10-13", "missed", { updatedAt: 9_000 })],
    });
    assert.equal(attack.status, 200);
    assert.equal(attack.body.changes.habits.length, 1, "Bob only sees his own copy");
    assert.equal(attack.body.changes.habits[0].title, "Hacked");

    const aliceView = await sync(alice.accessToken, 0);
    assert.equal(aliceView.body.changes.habits[0].title, "Alice's habit", "Alice's row is untouched");
    assert.equal(aliceView.body.changes.habitMarks.length, 1, "Bob's mark didn't land on Alice's habit");
  });

  test("marks for a habit the user doesn't own are rejected", async () => {
    const { accessToken } = await verifiedUser("sync-orphan");
    const res = await sync(accessToken, 0, { habitMarks: [mark(randomUUID(), "2026-10-12")] });
    assert.equal(res.status, 200);
    assert.equal(res.body.rejected[0].reason, "Unknown habit");
    assert.equal(res.body.changes.habitMarks.length, 0);
  });

  test("future days can't be marked", async () => {
    const { accessToken } = await verifiedUser("sync-future");
    const h = habit();
    const res = await sync(accessToken, 0, { habits: [h], habitMarks: [mark(h.id, "2099-01-01")] });
    assert.equal(res.body.rejected[0].reason, "Can't mark a future day");
  });

  test("invalid records are rejected one by one, valid ones still apply", async () => {
    const { accessToken } = await verifiedUser("sync-invalid");
    const res = await sync(accessToken, 0, {
      habits: [habit({ title: "" }), habit({ startedOn: "2026-02-30" }), habit({ id: "not-a-uuid" }), habit()],
      habitMarks: [{ ...mark(randomUUID(), "2026-10-12"), id: "wrong-id" }],
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.rejected.length, 4);
    assert.equal(res.body.changes.habits.length, 1);
  });

  test("rejects a malformed request body", async () => {
    const { accessToken } = await verifiedUser("sync-bad");
    const res = await api("POST", "/api/v1/sync", { token: accessToken, body: { cursor: -1 } });
    assert.equal(res.status, 400);
    const tooMany = await sync(accessToken, 0, { habits: Array.from({ length: 501 }, () => habit()) });
    assert.equal(tooMany.status, 400);
  });

  test("an edit from an older app (no `missed`) keeps the task marked missed", async () => {
    const { accessToken } = await verifiedUser("sync-missed-old-edit");
    const task = {
      id: randomUUID(),
      weekStart: "2026-11-09",
      title: "No junk food",
      done: false,
      missed: true,
      carriedFromId: null,
      carriedToId: null,
      sortOrder: 0,
      updatedAt: 1_000,
      deletedAt: null,
    };
    await sync(accessToken, 0, { weeklyTasks: [task] });
    const { missed: _dropped, ...fromOldApp } = task;
    const res = await sync(accessToken, 0, { weeklyTasks: [{ ...fromOldApp, title: "No junk food at all", updatedAt: 2_000 }] });
    const saved = res.body.changes.weeklyTasks.find((item) => item.id === task.id);
    assert.equal(saved.title, "No junk food at all", "the edit itself is kept");
    assert.equal(saved.missed, true, "and so is the missed mark");
  });

  test("a big download comes in pages under the size limit", async () => {
    const { accessToken } = await verifiedUser("sync-pages");
    const long = "x".repeat(49_000);
    const lesson = (index) => ({ id: randomUUID(), title: `Long ${index}`, body: long, lessonDate: "2026-11-01", tags: [], updatedAt: Date.now(), deletedAt: null });
    for (let batch = 0; batch < 3; batch += 1) {
      const res = await sync(accessToken, 0, { lessons: Array.from({ length: 25 }, (_, index) => lesson(batch * 25 + index)) });
      assert.equal(res.status, 200);
    }
    // 75 lessons of ~49 KB is ~3.7 MB: more than one page.
    const first = await sync(accessToken, 0);
    assert.equal(first.body.hasMore, true);
    assert.ok(first.body.changes.lessons.length < 75, `${first.body.changes.lessons.length} in the first page`);
    assert.ok(Buffer.byteLength(JSON.stringify(first.body)) < 4_500_000);
    const second = await sync(accessToken, first.body.cursor);
    const ids = new Set([...first.body.changes.lessons, ...second.body.changes.lessons].map((item) => item.id));
    assert.equal(ids.size, 75, "nothing lost or repeated across pages");
    assert.equal(second.body.hasMore, false);
  });

  test("a weekly task can be marked missed mid-week; older apps that don't send it get false", async () => {
    const { accessToken } = await verifiedUser("sync-missed");
    const task = (overrides) => ({
      id: randomUUID(),
      weekStart: "2026-11-09",
      title: "No junk food this week",
      done: false,
      carriedFromId: null,
      carriedToId: null,
      sortOrder: 0,
      updatedAt: Date.now(),
      deletedAt: null,
      ...overrides,
    });
    const slipped = task({ missed: true });
    const oldApp = task({ title: "Call the bank" }); // no `missed` at all
    const res = await sync(accessToken, 0, { weeklyTasks: [slipped, oldApp] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.rejected, []);
    const byId = Object.fromEntries(res.body.changes.weeklyTasks.map((item) => [item.id, item]));
    assert.equal(byId[slipped.id].missed, true);
    assert.equal(byId[oldApp.id].missed, false);
  });

  test("week rollover data: carrying an unfinished task links both weeks", async () => {
    const { accessToken } = await verifiedUser("sync-carry");
    const original = {
      id: randomUUID(),
      weekStart: "2026-10-12",
      title: "Complete the resume",
      done: false,
      carriedFromId: null,
      carriedToId: null,
      sortOrder: 0,
      updatedAt: 1_000,
      deletedAt: null,
    };
    await sync(accessToken, 0, { weeklyTasks: [original] });

    const copy = { ...original, id: randomUUID(), weekStart: "2026-10-19", carriedFromId: original.id, updatedAt: 2_000 };
    const res = await sync(accessToken, 0, {
      weeklyTasks: [{ ...original, carriedToId: copy.id, updatedAt: 2_000 }, copy],
    });
    const byId = Object.fromEntries(res.body.changes.weeklyTasks.map((task) => [task.id, task]));
    assert.equal(byId[original.id].carriedToId, copy.id);
    assert.equal(byId[original.id].done, false, "the original stays not-done (✗)");
    assert.equal(byId[copy.id].carriedFromId, original.id);
    assert.equal(byId[copy.id].weekStart, "2026-10-19");
  });

  test("nothing new: the same cursor back, then another phone's change still arrives", async () => {
    const { accessToken } = await verifiedUser("sync-quiet");
    const first = await sync(accessToken, 0, { habits: [habit()] });
    const cursor = first.body.cursor;

    // Up to date and sending nothing (the shortcut).
    const quiet = await sync(accessToken, cursor);
    assert.equal(quiet.status, 200);
    assert.deepEqual(
      { cursor: quiet.body.cursor, hasMore: quiet.body.hasMore, fullResync: quiet.body.fullResync, rejected: quiet.body.rejected },
      { cursor, hasMore: false, fullResync: false, rejected: [] }
    );
    assert.ok(Object.values(quiet.body.changes).every((list) => list.length === 0));
    assert.equal(quiet.body.changes.habits.length, 0);

    // Another phone adds a habit; this phone's next empty sync pulls it.
    const other = habit({ title: "Stretch" });
    await sync(accessToken, cursor, { habits: [other] });
    const next = await sync(accessToken, cursor);
    assert.deepEqual(
      next.body.changes.habits.map((item) => item.title),
      ["Stretch"]
    );
    assert.ok(next.body.cursor > cursor);

    // A brand-new account with nothing yet.
    const fresh = await verifiedUser("sync-quiet-new");
    const empty = await sync(fresh.accessToken, 0);
    assert.deepEqual([empty.body.cursor, empty.body.fullResync, empty.body.changes.habits.length], [0, false, 0]);
  });

  test("a cursor from the future triggers a full resync", async () => {
    const { accessToken } = await verifiedUser("sync-reset");
    await sync(accessToken, 0, { habits: [habit()] });
    const res = await sync(accessToken, 999);
    assert.equal(res.body.fullResync, true);
    assert.equal(res.body.changes.habits.length, 1);
  });

  test("a diary entry round-trips; its text is encrypted at rest, tags stay readable", async () => {
    const { accessToken } = await verifiedUser("sync-diary");
    const entry = {
      id: "2026-12-23", // the day is the id
      dayRating: 4,
      tension: "Deadline slipping on the report",
      tensionTags: ["Work", "Deadlines"],
      win: "Sent the first draft anyway",
      winTags: ["Finished something"],
      gratitude: "A quiet evening at home",
      gratTags: ["Family", "Home"],
      updatedAt: Date.now(),
      deletedAt: null,
    };
    const first = await sync(accessToken, 0, { diaryEntries: [entry] });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.rejected, []);
    const back = first.body.changes.diaryEntries.find((item) => item.id === entry.id);
    assert.ok(back, "the entry comes back");
    assert.equal(back.dayRating, 4);
    assert.equal(back.tension, entry.tension);
    assert.equal(back.gratitude, entry.gratitude);
    assert.deepEqual(back.tensionTags, ["Work", "Deadlines"]);
    assert.deepEqual(back.gratTags, ["Family", "Home"]);

    // Stored encrypted (the plaintext never sits in the column); tags readable.
    const [row] = await sql("SELECT tension_enc, tension_tags, day_rating FROM diary_entries WHERE entry_date = ?", ["2026-12-23"]);
    assert.ok(!row.tension_enc.includes("Deadline"), "tension is encrypted at rest");
    assert.deepEqual(typeof row.tension_tags === "string" ? JSON.parse(row.tension_tags) : row.tension_tags, ["Work", "Deadlines"]);
    assert.equal(Number(row.day_rating), 4);

    // A one-tap entry (rating only, no notes or tags) is valid.
    const minimal = { id: "2026-12-22", dayRating: 3, tension: "", tensionTags: [], win: "", winTags: [], gratitude: "", gratTags: [], updatedAt: Date.now(), deletedAt: null };
    const second = await sync(accessToken, 0, { diaryEntries: [minimal] });
    assert.deepEqual(second.body.rejected, []);

    // Deleting syncs as a tombstone.
    const third = await sync(accessToken, 0, { diaryEntries: [{ ...entry, updatedAt: Date.now(), deletedAt: Date.now() }] });
    const tomb = third.body.changes.diaryEntries.find((item) => item.id === entry.id);
    assert.ok(tomb.deletedAt, "the deletion comes back as a tombstone");
  });
});
