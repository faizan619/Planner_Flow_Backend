import "server-only";
import { createHash, randomBytes } from "node:crypto";
import ExcelJS from "exceljs";
import { json, query, queryOne } from "@/server/db";
import { decrypt } from "@/server/crypto";
import { publicUser } from "@/server/users";

// "Export my data": everything a user has, as JSON (complete backup) or
// Excel (one readable sheet per kind of data; the Books sheet uses the
// tracker's columns so it can be imported again).
//
// The app can't download a file itself without extra native code, so it asks
// for a one-time link (createExportLink) and opens it in the phone's browser.

const LINK_MINUTES = 10;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export async function createExportLink(userId, format, origin) {
  const token = randomBytes(32).toString("base64url");
  await query(
    "INSERT INTO export_tokens (token_hash, user_id, format, expires_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP + INTERVAL ? MINUTE)",
    [sha256(token), userId, format, LINK_MINUTES]
  );
  return { url: `${origin}/api/v1/export/download?token=${token}`, expiresInMinutes: LINK_MINUTES };
}

// Uses up a link. Returns { userId, format } or null (unknown, used or expired).
export async function redeemExportLink(token) {
  const hash = sha256(token);
  const row = await queryOne(
    `SELECT user_id AS userId, format FROM export_tokens
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP`,
    [hash]
  );
  if (!row) return null;
  const claimed = await query("UPDATE export_tokens SET used_at = CURRENT_TIMESTAMP WHERE token_hash = ? AND used_at IS NULL", [hash]);
  return claimed.affectedRows === 1 ? row : null;
}

// ---- collecting the data ----------------------------------------------------

const live = "deleted_at IS NULL";
const bool = (value) => (value === null ? null : Boolean(value));

export async function collectUserData(user) {
  const id = user.id;
  const [habits, habitMarks, weeks, weeklyTasks, reminders, lessons, books, bookReadings, readingGoals, inbox, transactions, budgets, subscriptions, routines, diary] = await Promise.all([
    query(`SELECT id, title, sort_order AS sortOrder, started_on AS startedOn, archived_on AS archivedOn FROM habits WHERE user_id = ? AND ${live} ORDER BY sort_order`, [id]),
    query(`SELECT habit_id AS habitId, mark_date AS date, status FROM habit_marks WHERE user_id = ? AND ${live} ORDER BY mark_date`, [id]),
    query(`SELECT start_date AS weekStart, motivation FROM weeks WHERE user_id = ? AND ${live} ORDER BY start_date`, [id]),
    query(
      `SELECT id, week_start AS weekStart, title, done, missed, carried_from_id AS carriedFromId, carried_to_id AS carriedToId
       FROM weekly_tasks WHERE user_id = ? AND ${live} ORDER BY week_start, sort_order`,
      [id]
    ),
    query(
      `SELECT id, kind, text, remind_at AS remindAt, done, person, amount_minor AS amountMinor, currency, direction
       FROM reminders WHERE user_id = ? AND ${live} ORDER BY updated_at`,
      [id]
    ),
    query(`SELECT id, title_enc AS title, body_enc AS body, lesson_date AS lessonDate, tags, book_id AS bookId FROM lessons WHERE user_id = ? AND ${live} ORDER BY lesson_date`, [id]),
    query(`SELECT id, title, author, genre, cover_id AS coverId FROM books WHERE user_id = ? AND ${live} ORDER BY title`, [id]),
    query(
      `SELECT id, book_id AS bookId, read_number AS readNumber, type, status, start_date AS startDate, end_date AS endDate, rating
       FROM book_readings WHERE user_id = ? AND ${live}`,
      [id]
    ),
    query(`SELECT year, target FROM reading_goals WHERE user_id = ? AND ${live} ORDER BY year`, [id]),
    query(
      `SELECT a.title, a.body, a.created_at AS sentAt, r.read_at AS readAt
       FROM announcement_recipients r JOIN announcements a ON a.id = r.announcement_id
       WHERE r.user_id = ? ORDER BY a.created_at`,
      [id]
    ),
    query(
      `SELECT id, kind, amount_minor AS amountMinor, currency, category, method, tx_date AS date, note, owed_id AS owedId,
              subscription_id AS subscriptionId
       FROM transactions WHERE user_id = ? AND ${live} ORDER BY tx_date, updated_at`,
      [id]
    ),
    query(`SELECT category, currency, amount_minor AS amountMinor FROM budgets WHERE user_id = ? AND ${live} ORDER BY currency, category`, [id]),
    query(
      `SELECT id, name, amount_minor AS amountMinor, currency, category, method, cycle, cycle_count AS cycleCount,
              start_date AS startDate, next_due AS nextDue, trial_ends_on AS trialEndsOn, status, cancelled_on AS cancelledOn, note
       FROM subscriptions WHERE user_id = ? AND ${live} ORDER BY name`,
      [id]
    ),
    query(
      `SELECT id, name, amount_minor AS amountMinor, currency, category, method, days, times_per_day AS timesPerDay,
              start_date AS startDate, status
       FROM routines WHERE user_id = ? AND ${live} ORDER BY name`,
      [id]
    ),
    query(
      `SELECT entry_date AS date, day_rating AS dayRating, tension_enc AS tension, tension_tags AS tensionTags,
              win_enc AS win, win_tags AS winTags, gratitude_enc AS gratitude, grat_tags AS gratTags
       FROM diary_entries WHERE user_id = ? AND ${live} ORDER BY entry_date`,
      [id]
    ),
  ]);

  return {
    exportedAt: new Date().toISOString(),
    user: publicUser(user),
    habits,
    habitMarks,
    weeks,
    weeklyTasks: weeklyTasks.map((task) => ({ ...task, done: bool(task.done), missed: bool(task.missed) })),
    reminders: reminders.map((r) => ({
      ...r,
      done: bool(r.done),
      remindAt: r.remindAt === null ? null : new Date(Number(r.remindAt)).toISOString(),
      amountMinor: r.amountMinor === null ? null : Number(r.amountMinor),
    })),
    lessons: lessons.map((lesson) => ({
      ...lesson,
      title: decrypt(lesson.title, `${id}:${lesson.id}:title`),
      body: decrypt(lesson.body, `${id}:${lesson.id}:body`),
      tags: json(lesson.tags),
    })),
    books,
    bookReadings: bookReadings.map((r) => ({ ...r, rating: r.rating === null ? null : Number(r.rating) })),
    readingGoals,
    inbox,
    transactions: transactions.map((t) => ({ ...t, amountMinor: Number(t.amountMinor) })),
    budgets: budgets.map((b) => ({ ...b, amountMinor: Number(b.amountMinor) })),
    subscriptions: subscriptions.map((sub) => ({ ...sub, amountMinor: Number(sub.amountMinor), cycleCount: Number(sub.cycleCount) })),
    routines: routines.map((routine) => ({ ...routine, amountMinor: Number(routine.amountMinor), timesPerDay: Number(routine.timesPerDay) })),
    diary: diary.map((entry) => ({
      date: entry.date,
      dayRating: entry.dayRating === null ? null : Number(entry.dayRating),
      tension: decrypt(entry.tension, `${id}:${entry.date}:tension`),
      win: decrypt(entry.win, `${id}:${entry.date}:win`),
      gratitude: decrypt(entry.gratitude, `${id}:${entry.date}:gratitude`),
      tensionTags: json(entry.tensionTags),
      winTags: json(entry.winTags),
      gratTags: json(entry.gratTags),
    })),
  };
}

// Category slugs from the app → readable names ("eating_out" → "Eating out").
const categoryName = (slug) => (slug === "all" ? "Overall" : `${slug[0].toUpperCase()}${slug.slice(1).replace(/_/g, " ")}`);
const METHOD_LABELS = { cash: "Cash", upi: "UPI", card: "Card", bank: "Bank", other: "Other" };

// ---- Excel ------------------------------------------------------------------

const TYPE_LABELS = { hardcopy: "Hardcopy", softcopy: "Softcopy", audiobook: "Audiobook" };
const STATUS_LABELS = { planned: "Planned", reading: "Reading", completed: "Completed" };
// "YYYY-MM-DD" → a real Excel date (shown day-first, like the tracker).
const excelDate = (day) => (day ? new Date(`${day}T00:00:00Z`) : null);

// Lesson notes are HTML from the app's rich text editor (older ones are plain
// text). Excel gets readable text; same rules as the app's lib/richText.js.
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };
function htmlToText(body) {
  if (!body || !/<\/?(p|h[1-6]|ul|ol|li|blockquote|strong|em|u|s|code|br|mark|a|span)\b[^>]*>/i.test(body)) return body ?? "";
  return body
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<\/li>/gi, "</li>")
    .replace(/<li\b[^>]*>/gi, "• ")
    .replace(/<\/(p|h[1-6]|li|blockquote|ul|ol)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, name) => ENTITIES[name])
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function addSheet(workbook, name, columns, rows) {
  const sheet = workbook.addWorksheet(name);
  sheet.columns = columns.map(([header, key, width = 18, numFmt]) => ({ header, key, width, style: numFmt ? { numFmt } : {} }));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  for (const row of rows) sheet.addRow(row);
}

export async function buildWorkbook(data) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Planner Flow";
  workbook.created = new Date();
  const DATE = "dd/mm/yyyy";
  const habitTitles = new Map(data.habits.map((habit) => [habit.id, habit.title]));
  const books = new Map(data.books.map((book) => [book.id, book]));

  // Same columns as the book tracker, so this sheet can be imported again.
  addSheet(
    workbook,
    "Books",
    [["Sr No", "srNo", 8], ["Book Title", "title", 36], ["Author", "author", 24], ["Genre", "genre"], ["Type", "type", 12], ["Start Date", "start", 12, DATE], ["End Date", "end", 12, DATE], ["Status", "status", 12], ["Rating", "rating", 8]],
    data.bookReadings
      .filter((r) => books.has(r.bookId))
      .sort((a, b) => (a.startDate ?? "9999").localeCompare(b.startDate ?? "9999"))
      .map((r) => {
        const book = books.get(r.bookId);
        return {
          srNo: r.readNumber,
          title: book.title,
          author: book.author,
          genre: book.genre,
          type: TYPE_LABELS[r.type],
          start: excelDate(r.startDate),
          end: excelDate(r.endDate),
          status: STATUS_LABELS[r.status],
          rating: r.rating,
        };
      })
  );
  addSheet(workbook, "Reading goals", [["Year", "year", 8], ["Books", "target", 8]], data.readingGoals);
  addSheet(
    workbook,
    "Habits",
    [["Habit", "title", 36], ["Started", "started", 12, DATE], ["Stopped", "stopped", 12, DATE]],
    data.habits.map((habit) => ({ title: habit.title, started: excelDate(habit.startedOn), stopped: excelDate(habit.archivedOn) }))
  );
  addSheet(
    workbook,
    "Habit marks",
    [["Date", "date", 12, DATE], ["Habit", "habit", 36], ["Mark", "mark", 10]],
    data.habitMarks
      .filter((mark) => habitTitles.has(mark.habitId))
      .map((mark) => ({ date: excelDate(mark.date), habit: habitTitles.get(mark.habitId), mark: mark.status === "done" ? "Done" : "Missed" }))
  );
  addSheet(
    workbook,
    "Weekly tasks",
    [["Week of", "week", 12, DATE], ["Task", "title", 40], ["Done", "done", 8], ["Carried over", "carried", 14]],
    data.weeklyTasks.map((task) => ({
      week: excelDate(task.weekStart),
      title: task.title,
      done: task.done ? "Yes" : task.missed ? "Missed" : "No",
      carried: task.carriedToId ? "To a later week" : task.carriedFromId ? "From earlier" : "",
    }))
  );
  addSheet(workbook, "Motivation", [["Week of", "week", 12, DATE], ["Motivation", "motivation", 60]], data.weeks.map((week) => ({ week: excelDate(week.weekStart), motivation: week.motivation })));
  addSheet(
    workbook,
    "Notes",
    [["Note", "text", 50], ["Remind at", "remindAt", 20, "dd/mm/yyyy hh:mm"], ["Done", "done", 8]],
    data.reminders
      .filter((r) => r.kind === "note")
      .map((r) => ({ text: r.text, remindAt: r.remindAt ? new Date(r.remindAt) : null, done: r.done ? "Yes" : "No" }))
  );
  addSheet(
    workbook,
    "Money",
    [["Person", "person", 24], ["Direction", "direction", 14], ["Amount", "amount", 12, "#,##0.00"], ["Currency", "currency", 9], ["For", "text", 36], ["Settled", "settled", 9]],
    data.reminders
      .filter((r) => r.kind === "money")
      .map((r) => ({
        person: r.person,
        direction: r.direction === "i_owe" ? "I owe" : "Owed to me",
        amount: r.amountMinor / 100,
        currency: r.currency,
        text: r.text,
        settled: r.done ? "Yes" : "No",
      }))
  );
  addSheet(
    workbook,
    "Spending",
    [["Date", "date", 12, DATE], ["Type", "kind", 10], ["Category", "category", 18], ["Amount", "amount", 12, "#,##0.00"], ["Currency", "currency", 9], ["Paid by", "method", 10], ["Note", "note", 40]],
    data.transactions.map((t) => ({
      date: excelDate(t.date),
      kind: t.kind === "income" ? "Income" : "Expense",
      category: categoryName(t.category),
      amount: t.amountMinor / 100,
      currency: t.currency,
      method: METHOD_LABELS[t.method] ?? "",
      note: t.note,
    }))
  );
  addSheet(
    workbook,
    "Budgets",
    [["Category", "category", 18], ["Monthly limit", "amount", 14, "#,##0.00"], ["Currency", "currency", 9]],
    data.budgets.map((b) => ({ category: categoryName(b.category), amount: b.amountMinor / 100, currency: b.currency }))
  );
  addSheet(
    workbook,
    "Subscriptions",
    [["Name", "name", 24], ["Amount", "amount", 12, "#,##0.00"], ["Currency", "currency", 9], ["Every", "every", 12], ["Next payment", "nextDue", 14, DATE], ["Category", "category", 18], ["Status", "status", 11], ["Note", "note", 36]],
    (data.subscriptions ?? []).map((sub) => ({
      name: sub.name,
      amount: sub.amountMinor / 100,
      currency: sub.currency,
      every: `${sub.cycleCount === 1 ? "" : `${sub.cycleCount} `}${sub.cycle}${sub.cycleCount === 1 ? "" : "s"}`,
      nextDue: excelDate(sub.nextDue),
      category: categoryName(sub.category),
      status: sub.status === "active" ? (sub.trialEndsOn === sub.nextDue ? "Free trial" : "Active") : "Cancelled",
      note: sub.note,
    }))
  );
  addSheet(
    workbook,
    "Routines",
    [["Name", "name", 24], ["Amount", "amount", 12, "#,##0.00"], ["Currency", "currency", 9], ["Times a day", "times", 11], ["Days", "days", 26], ["Category", "category", 18], ["Status", "status", 10]],
    (data.routines ?? []).map((routine) => ({
      name: routine.name,
      amount: routine.amountMinor / 100,
      currency: routine.currency,
      times: routine.timesPerDay,
      days: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].filter((_, index) => routine.days[index] === "1").join(", "),
      category: categoryName(routine.category),
      status: routine.status === "active" ? "Active" : "Paused",
    }))
  );
  addSheet(
    workbook,
    "Life lessons",
    [["Date", "date", 12, DATE], ["Lesson", "title", 36], ["Notes", "body", 80], ["Tags", "tags", 24]],
    data.lessons.map((lesson) => ({ date: excelDate(lesson.lessonDate), title: lesson.title, body: htmlToText(lesson.body), tags: lesson.tags.join(", ") }))
  );
  addSheet(
    workbook,
    "Diary",
    [["Date", "date", 12, DATE], ["Mood (1–5)", "mood", 10], ["Point of tension", "tension", 40], ["Tension tags", "tensionTags", 24], ["Win", "win", 40], ["Win tags", "winTags", 24], ["Gratitude", "gratitude", 40], ["Gratitude tags", "gratTags", 24]],
    (data.diary ?? []).map((entry) => ({
      date: excelDate(entry.date),
      mood: entry.dayRating ?? "",
      tension: entry.tension,
      tensionTags: entry.tensionTags.join(", "),
      win: entry.win,
      winTags: entry.winTags.join(", "),
      gratitude: entry.gratitude,
      gratTags: entry.gratTags.join(", "),
    }))
  );
  addSheet(
    workbook,
    "Inbox",
    [["Sent", "sentAt", 20, "dd/mm/yyyy hh:mm"], ["Title", "title", 36], ["Message", "body", 80], ["Read", "read", 8]],
    data.inbox.map((item) => ({ sentAt: new Date(item.sentAt), title: item.title, body: item.body, read: item.readAt ? "Yes" : "No" }))
  );

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export const exportFileName = (format) => `planner-flow-${new Date().toISOString().slice(0, 10)}.${format}`;
