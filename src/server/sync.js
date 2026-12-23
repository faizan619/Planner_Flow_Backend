import "server-only";
import { z } from "zod";
import { json, queryOne, transaction } from "@/server/db";
import { BOOK_TYPES, READING_STATUSES, readingProblems } from "@/server/books";
import { decrypt, encrypt } from "@/server/crypto";
import { sanitizeRichText, text } from "@/server/sanitize";
import { addDays, isValidDay, todayIn } from "@/server/dates";

// Offline sync for the app's own records (POST /api/v1/sync).
//
// The app sends the records it changed since the last sync and its cursor;
// the server keeps whichever version of each record has the newer updatedAt
// (last write wins), then returns the records that changed after the cursor,
// at most PULL_LIMIT per response (`hasMore` says to ask again).
// Every read and write is filtered by the signed-in user's id, and each
// table's primary key starts with user_id, so a record id sent by one user
// can never reach another user's row.

const day = z.string().refine(isValidDay, "Use a YYYY-MM-DD date");
const timestamp = z.number().int().nonnegative().max(8_000_000_000_000);
const base = { updatedAt: timestamp, deletedAt: timestamp.nullable() };
const amount = z.number().int().positive().max(100_000_000_000); // minor units (paise)
const currency = z.string().regex(/^[A-Z]{3}$/);
// Expense categories and income sources: the app's own list ("food",
// "salary", …), checked by shape so new ones don't need a server change.
const categorySlug = z.string().regex(/^[a-z][a-z0-9_]{0,29}$/, "Unknown category");

// Each entity: its table, key column, wire fields → columns, and zod schema.
// Optional `write(record, userId)` / `read(row, userId)` convert between the
// wire format and stored values (e.g. encryption). Optional `owner` (one or
// a list) names a field that must point at one of the user's own records in
// another table.
// Order matters when applying: parents (habits, books) come before children.
const ENTITIES = {
  habits: {
    table: "habits",
    key: "id",
    columns: { title: "title", sortOrder: "sort_order", startedOn: "started_on", archivedOn: "archived_on" },
    schema: z.object({
      id: z.uuid(),
      title: text(z.string().trim().min(1).max(120)),
      sortOrder: z.number().int(),
      startedOn: day,
      archivedOn: day.nullable(),
      ...base,
    }),
  },
  weeks: {
    table: "weeks",
    key: "start_date",
    columns: { motivation: "motivation" },
    schema: z.object({
      id: day, // the week's first day
      motivation: text(z.string().max(300)),
      ...base,
    }),
  },
  weeklyTasks: {
    table: "weekly_tasks",
    added: ["missed"],
    key: "id",
    columns: {
      weekStart: "week_start",
      title: "title",
      done: "done",
      missed: "missed",
      carriedFromId: "carried_from_id",
      carriedToId: "carried_to_id",
      sortOrder: "sort_order",
    },
    schema: z.object({
      id: z.uuid(),
      weekStart: day,
      title: text(z.string().trim().min(1).max(200)),
      done: z.boolean(),
      // Marked "didn't make it" mid-week. Older apps don't send it (see `added`).
      missed: z.boolean().default(false),
      carriedFromId: z.uuid().nullable(),
      carriedToId: z.uuid().nullable(),
      sortOrder: z.number().int(),
      ...base,
    }),
  },
  habitMarks: {
    table: "habit_marks",
    key: "id",
    columns: { habitId: "habit_id", date: "mark_date", status: "status" },
    schema: z
      .object({
        id: z.string().max(48),
        habitId: z.uuid(),
        date: day,
        status: z.enum(["done", "missed"]),
        ...base,
      })
      .refine((mark) => mark.id === `${mark.habitId}_${mark.date}`, "id must be <habitId>_<date>"),
    owner: { field: "habitId", table: "habits", message: "Unknown habit" },
  },
  reminders: {
    table: "reminders",
    key: "id",
    columns: {
      kind: "kind",
      text: "text",
      remindAt: "remind_at",
      done: "done",
      person: "person",
      amountMinor: "amount_minor",
      currency: "currency",
      direction: "direction",
    },
    schema: z
      .object({
        id: z.uuid(),
        kind: z.enum(["note", "money"]),
        text: text(z.string().trim().max(500)),
        remindAt: timestamp.nullable(),
        done: z.boolean(),
        person: text(z.string().trim().max(100).nullable()),
        amountMinor: amount.nullable(),
        currency: currency.nullable(),
        direction: z.enum(["i_owe", "owed_to_me"]).nullable(),
        ...base,
      })
      .superRefine((reminder, ctx) => {
        if (reminder.deletedAt) return;
        if (reminder.kind === "note" && !reminder.text) {
          ctx.addIssue({ code: "custom", message: "A note needs text" });
        }
        if (reminder.kind === "money" && (!reminder.person || !reminder.amountMinor || !reminder.currency || !reminder.direction)) {
          ctx.addIssue({ code: "custom", message: "Money needs a person, amount, currency and direction" });
        }
      }),
  },
  books: {
    table: "books",
    added: ["coverId"],
    key: "id",
    columns: { title: "title", author: "author", genre: "genre", coverId: "cover_id" },
    schema: z.object({
      id: z.uuid(),
      title: text(z.string().trim().min(1).max(200)),
      author: text(z.string().trim().max(150)),
      genre: text(z.string().trim().max(60)),
      // Open Library cover number the user picked (covers.openlibrary.org/b/id/<n>-M.jpg).
      // Older apps don't send it (see `added`).
      coverId: z.number().int().positive().max(2_000_000_000).nullable().default(null),
      ...base,
    }),
  },
  bookReadings: {
    table: "book_readings",
    key: "id",
    columns: {
      bookId: "book_id",
      readNumber: "read_number",
      type: "type",
      status: "status",
      startDate: "start_date",
      endDate: "end_date",
      rating: "rating",
    },
    schema: z
      .object({
        id: z.uuid(),
        bookId: z.uuid(),
        readNumber: z.number().int().min(1).max(999),
        type: z.enum(BOOK_TYPES),
        status: z.enum(READING_STATUSES),
        startDate: day.nullable(),
        endDate: day.nullable(),
        rating: z.number().int().min(1).max(5).nullable(),
        ...base,
      })
      .superRefine((reading, ctx) => {
        if (reading.deletedAt) return;
        for (const message of readingProblems(reading)) ctx.addIssue({ code: "custom", message });
      }),
    owner: { field: "bookId", table: "books", message: "Unknown book" },
  },
  readingGoals: {
    table: "reading_goals",
    key: "year",
    columns: { target: "target" },
    schema: z.object({
      id: z.string().regex(/^(19|20|21)\d{2}$/, "Use a 4-digit year"), // the year
      target: z.number().int().min(1).max(1000),
      ...base,
    }),
  },
  // After books: a lesson can point at a book sent in the same sync.
  lessons: {
    table: "lessons",
    added: ["bookId"],
    key: "id",
    columns: { title: "title_enc", body: "body_enc", lessonDate: "lesson_date", tags: "tags", bookId: "book_id" },
    schema: z.object({
      id: z.uuid(),
      title: text(z.string().trim().min(1).max(200)),
      body: z.string().max(50000).transform(sanitizeRichText), // HTML from the app's editor, reduced to its own tags
      lessonDate: day,
      tags: z.array(text(z.string().trim().min(1).max(30))).max(10),
      // A note or quote about one of the user's books. Older apps don't send it.
      bookId: z.uuid().nullable().default(null),
      ...base,
    }),
    owner: { field: "bookId", table: "books", message: "Unknown book" },
    write: (lesson, userId) => ({
      ...lesson,
      title: encrypt(lesson.title, `${userId}:${lesson.id}:title`),
      body: encrypt(lesson.body, `${userId}:${lesson.id}:body`),
      tags: JSON.stringify(lesson.tags),
    }),
    read: (row, userId) => ({
      ...row,
      title: decrypt(row.title, `${userId}:${row.id}:title`),
      body: decrypt(row.body, `${userId}:${row.id}:body`),
      tags: json(row.tags),
    }),
  },
  // Before transactions, which may be payments of one sent in the same sync.
  subscriptions: {
    table: "subscriptions",
    key: "id",
    columns: {
      name: "name",
      amountMinor: "amount_minor",
      currency: "currency",
      category: "category",
      method: "method",
      cycle: "cycle",
      cycleCount: "cycle_count",
      startDate: "start_date",
      nextDue: "next_due",
      trialEndsOn: "trial_ends_on",
      status: "status",
      cancelledOn: "cancelled_on",
      note: "note",
    },
    schema: z
      .object({
        id: z.uuid(),
        name: text(z.string().trim().min(1).max(100)),
        amountMinor: amount,
        currency,
        category: categorySlug,
        method: z.enum(["cash", "upi", "card", "bank", "other"]).nullable(),
        cycle: z.enum(["week", "month", "year"]),
        cycleCount: z.number().int().min(1).max(36),
        startDate: day,
        nextDue: day,
        trialEndsOn: day.nullable(),
        status: z.enum(["active", "cancelled"]),
        cancelledOn: day.nullable(),
        note: text(z.string().trim().max(300)),
        ...base,
      })
      .refine((sub) => sub.nextDue >= sub.startDate, "The next payment can't be before the first one"),
  },
  // Money → Routines: spending on set days (the bus to college). The app
  // adds the expenses itself; they're ordinary transactions.
  routines: {
    table: "routines",
    key: "id",
    columns: {
      name: "name",
      amountMinor: "amount_minor",
      currency: "currency",
      category: "category",
      method: "method",
      days: "days",
      timesPerDay: "times_per_day",
      startDate: "start_date",
      status: "status",
    },
    schema: z.object({
      id: z.uuid(),
      name: text(z.string().trim().min(1).max(100)),
      amountMinor: amount,
      currency,
      category: categorySlug,
      method: z.enum(["cash", "upi", "card", "bank", "other"]).nullable(),
      days: z.string().regex(/^[01]{7}$/).refine((days) => days.includes("1"), "Pick at least one day"),
      timesPerDay: z.number().int().min(1).max(6),
      startDate: day,
      status: z.enum(["active", "paused"]),
      ...base,
    }),
  },
  // After reminders and subscriptions: an expense split with someone may
  // link to a money entry, and a subscription payment to its subscription,
  // sent in the same sync.
  transactions: {
    table: "transactions",
    added: ["subscriptionId"],
    key: "id",
    columns: {
      kind: "kind",
      amountMinor: "amount_minor",
      currency: "currency",
      category: "category",
      method: "method",
      date: "tx_date",
      note: "note",
      owedId: "owed_id",
      subscriptionId: "subscription_id",
    },
    schema: z.object({
      id: z.uuid(),
      kind: z.enum(["expense", "income"]),
      amountMinor: amount,
      currency,
      category: categorySlug,
      method: z.enum(["cash", "upi", "card", "bank", "other"]).nullable(),
      date: day,
      note: text(z.string().trim().max(300)),
      owedId: z.uuid().nullable(),
      // Apps before subscriptions (1.0.10 and older) don't send it.
      subscriptionId: z.uuid().nullable().default(null),
      ...base,
    }),
    owner: [
      { field: "owedId", table: "reminders", message: "Unknown money entry" },
      { field: "subscriptionId", table: "subscriptions", message: "Unknown subscription" },
    ],
  },
  budgets: {
    table: "budgets",
    key: "id",
    columns: { category: "category", currency: "currency", amountMinor: "amount_minor" },
    schema: z
      .object({
        id: z.string().max(40), // "<currency>:<category>"
        category: z.union([z.literal("all"), categorySlug]),
        currency,
        amountMinor: amount,
        ...base,
      })
      .refine((budget) => budget.id === `${budget.currency}:${budget.category}`, "id must be <currency>:<category>"),
  },
  // The Diary tab: one check-in per day, keyed by the day. The three prompts'
  // free text is encrypted like life lessons (personal); the quick-pick tags
  // stay readable so the app can tally them. day_rating is 1–5 or null.
  diaryEntries: {
    table: "diary_entries",
    key: "entry_date",
    columns: {
      dayRating: "day_rating",
      tension: "tension_enc",
      tensionTags: "tension_tags",
      win: "win_enc",
      winTags: "win_tags",
      gratitude: "gratitude_enc",
      gratTags: "grat_tags",
    },
    schema: z.object({
      id: day, // the day, "YYYY-MM-DD"
      dayRating: z.number().int().min(1).max(5).nullable(),
      tension: text(z.string().trim().max(500)),
      tensionTags: z.array(text(z.string().trim().min(1).max(40))).max(12),
      win: text(z.string().trim().max(500)),
      winTags: z.array(text(z.string().trim().min(1).max(40))).max(12),
      gratitude: text(z.string().trim().max(500)),
      gratTags: z.array(text(z.string().trim().min(1).max(40))).max(12),
      ...base,
    }),
    write: (entry, userId) => ({
      ...entry,
      tension: encrypt(entry.tension, `${userId}:${entry.id}:tension`),
      win: encrypt(entry.win, `${userId}:${entry.id}:win`),
      gratitude: encrypt(entry.gratitude, `${userId}:${entry.id}:gratitude`),
      tensionTags: JSON.stringify(entry.tensionTags),
      winTags: JSON.stringify(entry.winTags),
      gratTags: JSON.stringify(entry.gratTags),
    }),
    read: (row, userId) => ({
      ...row,
      tension: decrypt(row.tension, `${userId}:${row.id}:tension`),
      win: decrypt(row.win, `${userId}:${row.id}:win`),
      gratitude: decrypt(row.gratitude, `${userId}:${row.id}:gratitude`),
      tensionTags: json(row.tensionTags),
      winTags: json(row.winTags),
      gratTags: json(row.gratTags),
    }),
  },
};

export const ENTITY_NAMES = Object.keys(ENTITIES);
const MAX_PER_TYPE = 500;
const PULL_LIMIT = 300;
// A page of changes stops at about this many bytes (Vercel answers at most
// 4.5 MB), even before PULL_LIMIT records: long journal entries add up.
const PULL_BYTES = 3_000_000;

export const SyncRequest = z.object({
  cursor: z.number().int().nonnegative(),
  changes: z
    .object(Object.fromEntries(ENTITY_NAMES.map((name) => [name, z.array(z.unknown()).max(MAX_PER_TYPE).optional()])))
    .default({}),
});

function selectColumns(entity) {
  const fields = Object.entries(entity.columns).map(([field, column]) => `${column} AS ${field}`);
  return [`${entity.key} AS id`, ...fields, "updated_at AS updatedAt", "deleted_at AS deletedAt", "server_seq AS seq"].join(
    ", "
  );
}

// The answer when there is nothing to send back: same cursor, no changes.
const upToDate = (cursor) => ({
  cursor,
  hasMore: false,
  fullResync: false,
  changes: Object.fromEntries(ENTITY_NAMES.map((name) => [name, []])),
  rejected: [],
});

// Applies `changes` for `user` and returns { cursor, hasMore, fullResync, changes, rejected }.
export async function sync(user, { cursor, changes }) {
  // Most syncs (opening the app, the timer) send nothing and nothing changed
  // since the last one. One row read answers those, instead of locking the
  // user and checking every table.
  if (!ENTITY_NAMES.some((name) => changes[name]?.length)) {
    const latest = await queryOne("SELECT sync_seq AS seq FROM users WHERE id = ?", [user.id]);
    if (latest && Number(latest.seq) === cursor) return upToDate(cursor);
  }

  const rejected = [];
  const now = Date.now();

  return transaction(async (q) => {
    // Locking the user row serialises syncs for this user, so sequence
    // numbers are handed out in order.
    const [{ seq: startSeq }] = await q("SELECT sync_seq AS seq FROM users WHERE id = ? FOR UPDATE", [user.id]);
    let seq = Number(startSeq);
    const today = todayIn(user.timezone);

    for (const [name, entity] of Object.entries(ENTITIES)) {
      const valid = [];
      // Fields an older app didn't send (entity.added): an edit from it
      // keeps the stored value instead of resetting it to the default.
      const absent = new Map();
      for (const raw of changes[name] ?? []) {
        const result = entity.schema.safeParse(raw);
        if (!result.success) {
          rejected.push({ type: name, id: raw?.id ?? null, reason: result.error.issues[0]?.message ?? "invalid" });
          continue;
        }
        const missing = (entity.added ?? []).filter((field) => raw[field] === undefined);
        if (missing.length) absent.set(result.data, missing);
        valid.push(result.data);
      }
      if (!valid.length) continue;

      for (const owner of [entity.owner ?? []].flat()) await rejectUnowned(q, user.id, name, owner, valid, rejected);
      if (name === "habitMarks") rejectFutureMarks(valid, today, rejected);

      const records = valid.filter((record) => !record.rejected);
      if (!records.length) continue;

      const kept = (entity.added ?? []).map((field) => `, ${entity.columns[field]} AS ${field}`).join("");
      const existing = await q(
        `SELECT ${entity.key} AS id, updated_at AS updatedAt${kept} FROM ${entity.table} WHERE user_id = ? AND ${entity.key} IN (?)`,
        [user.id, records.map((record) => record.id)]
      );
      const known = new Map(existing.map((row) => [String(row.id), Number(row.updatedAt)]));
      const storedRows = new Map(existing.map((row) => [String(row.id), row]));

      const rows = [];
      for (const original of records) {
        let record = original;
        const missing = absent.get(original);
        const storedRow = storedRows.get(original.id);
        if (missing && storedRow) record = { ...original, ...Object.fromEntries(missing.map((field) => [field, storedRow[field]])) };
        // A clock running ahead mustn't make an edit unbeatable forever.
        const updatedAt = Math.min(record.updatedAt, now + 60_000);
        const current = known.get(record.id);
        if (current !== undefined && current >= updatedAt) continue; // server copy is newer
        known.set(record.id, updatedAt);
        seq += 1;
        const stored = entity.write ? entity.write(record, user.id) : record;
        rows.push([
          user.id,
          record.id,
          ...Object.keys(entity.columns).map((field) => stored[field]),
          updatedAt,
          record.deletedAt,
          seq,
        ]);
      }
      if (!rows.length) continue;

      const columns = [...Object.values(entity.columns), "updated_at", "deleted_at", "server_seq"];
      await q(
        `INSERT INTO ${entity.table} (user_id, ${entity.key}, ${columns.join(", ")}) VALUES ?
         ON DUPLICATE KEY UPDATE ${columns.map((column) => `${column} = VALUES(${column})`).join(", ")}`,
        [rows]
      );
    }

    if (seq !== Number(startSeq)) await q("UPDATE users SET sync_seq = ? WHERE id = ?", [seq, user.id]);

    // A cursor from the future (e.g. the account was recreated) means the
    // app's copy is out of step: send everything.
    const since = cursor > seq ? 0 : cursor;

    // Take the oldest PULL_LIMIT changes across all tables. If there are more,
    // the cursor stops at the last one sent and `hasMore` asks for the rest.
    const candidates = [];
    for (const [name, entity] of Object.entries(ENTITIES)) {
      const rows = await q(
        `SELECT ${selectColumns(entity)} FROM ${entity.table}
         WHERE user_id = ? AND server_seq > ? AND server_seq <= ? ORDER BY server_seq LIMIT ?`,
        [user.id, since, seq, PULL_LIMIT + 1]
      );
      for (const row of rows) candidates.push({ name, entity, row });
    }
    candidates.sort((a, b) => Number(a.row.seq) - Number(b.row.seq));

    // The oldest changes first, until PULL_LIMIT records or PULL_BYTES; the
    // cursor stops at the last one taken and `hasMore` asks for the rest.
    const pulled = Object.fromEntries(ENTITY_NAMES.map((name) => [name, []]));
    let taken = 0;
    let bytes = 0;
    let lastSeq = null;
    for (const { name, entity, row } of candidates.slice(0, PULL_LIMIT)) {
      if (bytes >= PULL_BYTES) break;
      taken += 1;
      lastSeq = Number(row.seq);
      const fields = { ...row };
      delete fields.seq;
      let record = {
        ...fields,
        id: String(row.id),
        updatedAt: Number(row.updatedAt),
        deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
        ...(row.done !== undefined && { done: Boolean(row.done) }),
        ...(row.missed !== undefined && { missed: Boolean(row.missed) }),
        ...(row.remindAt !== undefined && { remindAt: row.remindAt === null ? null : Number(row.remindAt) }),
        ...(row.amountMinor !== undefined && { amountMinor: row.amountMinor === null ? null : Number(row.amountMinor) }),
        ...(row.rating !== undefined && { rating: row.rating === null ? null : Number(row.rating) }),
        ...(row.dayRating !== undefined && { dayRating: row.dayRating === null ? null : Number(row.dayRating) }),
        ...(row.cycleCount !== undefined && { cycleCount: Number(row.cycleCount) }),
        ...(row.coverId !== undefined && { coverId: row.coverId === null ? null : Number(row.coverId) }),
      };
      if (entity.read) {
        try {
          record = entity.read(record, user.id);
        } catch (error) {
          // Unreadable (tampered with, or the key changed): never send garbage.
          console.error(`sync: could not read ${name} ${record.id}:`, error.message);
          continue;
        }
      }
      bytes += Buffer.byteLength(JSON.stringify(record));
      pulled[name].push(record);
    }
    const hasMore = candidates.length > taken;

    return {
      cursor: hasMore ? lastSeq : seq,
      hasMore,
      fullResync: since === 0 && cursor > 0,
      changes: pulled,
      rejected,
    };
  });
}

// A child record (mark, reading, split expense, subscription payment) must
// point at one of the user's own parent records (habit, book, money entry,
// subscription) — already stored or
// arriving in this same sync. An optional link left empty is fine.
async function rejectUnowned(q, userId, type, owner, records, rejected) {
  const parentIds = [...new Set(records.map((record) => record[owner.field]).filter(Boolean))];
  const owned = parentIds.length ? await q(`SELECT id FROM ${owner.table} WHERE user_id = ? AND id IN (?)`, [userId, parentIds]) : [];
  const ownedIds = new Set(owned.map((row) => row.id));
  for (const record of records) {
    if (record.rejected || record[owner.field] === null || ownedIds.has(record[owner.field])) continue;
    record.rejected = true;
    rejected.push({ type, id: record.id, reason: owner.message });
  }
}

// Marks can't be for a future day (one day of slack for devices whose clock
// or time zone differs).
function rejectFutureMarks(marks, today, rejected) {
  const latest = addDays(today, 1);
  for (const mark of marks) {
    if (mark.rejected || mark.date <= latest) continue;
    mark.rejected = true;
    rejected.push({ type: "habitMarks", id: mark.id, reason: "Can't mark a future day" });
  }
}
