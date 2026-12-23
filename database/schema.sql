-- =====================================================================
-- Planner Flow — TiDB / MySQL schema
--
-- Applied automatically on `next dev` start (src/instrumentation.js) or
-- manually with `npm run db:setup`. Every statement is idempotent, so
-- running it again is safe. Add new tables with CREATE TABLE IF NOT EXISTS
-- and new columns with ALTER TABLE … ADD COLUMN IF NOT EXISTS.
--
-- Order matters: tables referenced by foreign keys are created first.
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1. users — app users and admins, separated by `role`.
--    timezone / week_start_day decide what "today" and "this week" mean.
--    week_start_day: 1 = Monday … 7 = Sunday (ISO weekday numbers).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name               VARCHAR(100)    NOT NULL,
  email              VARCHAR(254)    NOT NULL,              -- stored lower-case
  password_hash      VARCHAR(255)    NOT NULL,              -- argon2id
  role               ENUM('user', 'admin') NOT NULL DEFAULT 'user',
  status             ENUM('active', 'deactivated') NOT NULL DEFAULT 'active',
  timezone           VARCHAR(64)     NOT NULL DEFAULT 'Asia/Kolkata',
  week_start_day     TINYINT UNSIGNED NOT NULL DEFAULT 1,
  currency           CHAR(3)         NOT NULL DEFAULT 'INR',
  email_verified_at  TIMESTAMP       NULL,
  last_login_at      TIMESTAMP       NULL,
  created_at         TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email)
);

-- Access tokens (JWTs) issued before this are refused: set when the user is
-- signed out everywhere (password reset, deactivation). See src/server/auth/session.js.
ALTER TABLE users ADD COLUMN IF NOT EXISTS tokens_valid_after TIMESTAMP NULL;


-- ---------------------------------------------------------------------
-- 2. refresh_tokens — one row per issued refresh token (only its SHA-256
--    hash is stored). Each login starts a `family`; every refresh revokes
--    the used token and issues the next one in the same family. Presenting
--    an already-revoked token means it was stolen, so the whole family is
--    revoked (src/server/auth/tokens.js).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id      BIGINT UNSIGNED NOT NULL,
  family_id    CHAR(36)        NOT NULL,
  token_hash   CHAR(64)        NOT NULL,
  expires_at   TIMESTAMP       NOT NULL,
  revoked_at   TIMESTAMP       NULL,
  replaced_by  BIGINT UNSIGNED NULL,
  user_agent   VARCHAR(255)    NULL,
  created_at   TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_refresh_tokens_hash (token_hash),
  KEY idx_refresh_tokens_user (user_id),
  KEY idx_refresh_tokens_family (family_id),
  CONSTRAINT fk_refresh_tokens_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 3. email_codes — 6-digit codes for email verification and password
--    reset. Only an HMAC of the code is stored; 5 wrong tries burn it.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_codes (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id     BIGINT UNSIGNED NOT NULL,
  purpose     ENUM('verify', 'reset') NOT NULL,
  code_hash   CHAR(64)        NOT NULL,
  expires_at  TIMESTAMP       NOT NULL,
  attempts    INT UNSIGNED    NOT NULL DEFAULT 0,
  used_at     TIMESTAMP       NULL,
  created_at  TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_email_codes_user (user_id, purpose),
  CONSTRAINT fk_email_codes_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 4. rate_limits — fixed-window counters (src/server/rateLimit.js). Kept
--    in the database because Vercel functions don't share memory.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket        VARCHAR(191)  NOT NULL,              -- e.g. "login:ip:1.2.3.4"
  window_start  TIMESTAMP     NOT NULL,
  hits          INT UNSIGNED  NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket)
);


-- =====================================================================
-- Synced tables (offline-first, POST /api/v1/sync — src/server/sync.js)
--
-- The app owns these records and generates their ids. Every synced table has:
--   updated_at  client time in ms of the last edit; the newer edit wins
--   deleted_at  set instead of deleting, so deletions reach other devices
--   server_seq  the user's sync counter when the row last changed; the app
--               pulls everything with server_seq > its cursor
-- The primary key always starts with user_id, so one user's record ids can
-- never touch another user's rows.
-- =====================================================================

-- Per-user sync counter (see server_seq above).
ALTER TABLE users ADD COLUMN IF NOT EXISTS sync_seq BIGINT UNSIGNED NOT NULL DEFAULT 0;


-- ---------------------------------------------------------------------
-- 5. habits — daily habits ("read 5 pages"). A habit shows in every week
--    from started_on until archived_on (exclusive), so new weeks pick up the
--    previous week's habits automatically.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS habits (
  user_id      BIGINT UNSIGNED NOT NULL,
  id           CHAR(36)        NOT NULL,
  title        VARCHAR(120)    NOT NULL,
  sort_order   INT             NOT NULL DEFAULT 0,
  started_on   DATE            NOT NULL,
  archived_on  DATE            NULL,
  updated_at   BIGINT UNSIGNED NOT NULL,
  deleted_at   BIGINT UNSIGNED NULL,
  server_seq   BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_habits_seq (user_id, server_seq),
  CONSTRAINT fk_habits_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 6. habit_marks — one mark per habit per day: done (straight line) or
--    missed (zigzag). No row = not marked; past unmarked days count as missed.
--    id is "<habit_id>_<YYYY-MM-DD>" so two devices marking the same day
--    update the same record.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS habit_marks (
  user_id      BIGINT UNSIGNED NOT NULL,
  id           VARCHAR(48)     NOT NULL,
  habit_id     CHAR(36)        NOT NULL,
  mark_date    DATE            NOT NULL,
  status       ENUM('done', 'missed') NOT NULL,
  updated_at   BIGINT UNSIGNED NOT NULL,
  deleted_at   BIGINT UNSIGNED NULL,
  server_seq   BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_habit_marks_seq (user_id, server_seq),
  KEY idx_habit_marks_habit (user_id, habit_id, mark_date),
  CONSTRAINT fk_habit_marks_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 7. weeks — per-week data: "This week's motivation", one line shown at the
--    top of the week page. Identified by its first day; new weeks copy the
--    previous week's motivation.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS weeks (
  user_id         BIGINT UNSIGNED NOT NULL,
  start_date      DATE            NOT NULL,
  motivation      VARCHAR(300)    NOT NULL DEFAULT '',
  updated_at      BIGINT UNSIGNED NOT NULL,
  deleted_at      BIGINT UNSIGNED NULL,
  server_seq      BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, start_date),
  KEY idx_weeks_seq (user_id, server_seq),
  CONSTRAINT fk_weeks_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 8. weekly_tasks — things to finish sometime this week. Once the week is
--    over, a task that isn't done counts as failed (✗). Carrying it creates a
--    copy in the next week (carried_from_id) and sets carried_to_id here.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS weekly_tasks (
  user_id          BIGINT UNSIGNED NOT NULL,
  id               CHAR(36)        NOT NULL,
  week_start       DATE            NOT NULL,
  title            VARCHAR(200)    NOT NULL,
  done             BOOLEAN         NOT NULL DEFAULT FALSE,
  carried_from_id  CHAR(36)        NULL,
  carried_to_id    CHAR(36)        NULL,
  sort_order       INT             NOT NULL DEFAULT 0,
  updated_at       BIGINT UNSIGNED NOT NULL,
  deleted_at       BIGINT UNSIGNED NULL,
  server_seq       BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_weekly_tasks_seq (user_id, server_seq),
  KEY idx_weekly_tasks_week (user_id, week_start),
  CONSTRAINT fk_weekly_tasks_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
-- Marked "didn't make it" during its week (✗ before the week is over),
-- e.g. a "no junk food this week" that slipped on Tuesday.
ALTER TABLE weekly_tasks ADD COLUMN IF NOT EXISTS missed BOOLEAN NOT NULL DEFAULT FALSE;


-- ---------------------------------------------------------------------
-- 9. reminders — quick notes ("bring X") with an optional reminder time,
--    and money entries ("give money to Y"). kind decides which fields apply:
--      note   text (required), remind_at (ms, UTC, optional), done
--      money  person, amount_minor (paise), currency, direction, done = settled
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reminders (
  user_id       BIGINT UNSIGNED NOT NULL,
  id            CHAR(36)        NOT NULL,
  kind          ENUM('note', 'money') NOT NULL,
  text          VARCHAR(500)    NOT NULL DEFAULT '',
  remind_at     BIGINT UNSIGNED NULL,
  done          BOOLEAN         NOT NULL DEFAULT FALSE,
  person        VARCHAR(100)    NULL,
  amount_minor  BIGINT UNSIGNED NULL,
  currency      CHAR(3)         NULL,
  direction     ENUM('i_owe', 'owed_to_me') NULL,
  updated_at    BIGINT UNSIGNED NOT NULL,
  deleted_at    BIGINT UNSIGNED NULL,
  server_seq    BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_reminders_seq (user_id, server_seq),
  CONSTRAINT fk_reminders_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 10. lessons — the life lessons journal. Title and text are personal, so
--     they are stored encrypted (src/server/crypto.js); tags stay readable
--     so they can be filtered.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS lessons (
  user_id      BIGINT UNSIGNED NOT NULL,
  id           CHAR(36)        NOT NULL,
  title_enc    TEXT            NOT NULL,
  body_enc     MEDIUMTEXT      NOT NULL,
  lesson_date  DATE            NOT NULL,
  tags         JSON            NOT NULL,
  updated_at   BIGINT UNSIGNED NOT NULL,
  deleted_at   BIGINT UNSIGNED NULL,
  server_seq   BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_lessons_seq (user_id, server_seq),
  CONSTRAINT fk_lessons_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
-- A lesson can be a note or quote about one of the user's books (the app's
-- Books → a book → Notes & quotes). NULL for ordinary lessons.
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS book_id CHAR(36) NULL;


-- ---------------------------------------------------------------------
-- 11. books — one row per book (title + author). Each time it is read is a
--     row in book_readings, so a re-read is a new reading of the same book.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS books (
  user_id     BIGINT UNSIGNED NOT NULL,
  id          CHAR(36)        NOT NULL,
  title       VARCHAR(200)    NOT NULL,
  author      VARCHAR(150)    NOT NULL DEFAULT '',
  genre       VARCHAR(60)     NOT NULL DEFAULT '',
  updated_at  BIGINT UNSIGNED NOT NULL,
  deleted_at  BIGINT UNSIGNED NULL,
  server_seq  BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_books_seq (user_id, server_seq),
  CONSTRAINT fk_books_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
-- The book's cover: an Open Library cover number the user picked in the app
-- (the image itself stays on covers.openlibrary.org). NULL: no cover.
ALTER TABLE books ADD COLUMN IF NOT EXISTS cover_id INT UNSIGNED NULL;


-- ---------------------------------------------------------------------
-- 12. book_readings — one reading of a book. read_number is the tracker's
--     "Sr No" (2 = second read). Rules (src/server/sync.js): end_date can't
--     be before start_date, and a rating (1–5) needs status = completed.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS book_readings (
  user_id      BIGINT UNSIGNED NOT NULL,
  id           CHAR(36)        NOT NULL,
  book_id      CHAR(36)        NOT NULL,
  read_number  SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  type         ENUM('hardcopy', 'softcopy', 'audiobook') NOT NULL,
  status       ENUM('planned', 'reading', 'completed') NOT NULL,
  start_date   DATE            NULL,
  end_date     DATE            NULL,
  rating       TINYINT UNSIGNED NULL,
  updated_at   BIGINT UNSIGNED NOT NULL,
  deleted_at   BIGINT UNSIGNED NULL,
  server_seq   BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_book_readings_seq (user_id, server_seq),
  KEY idx_book_readings_book (user_id, book_id),
  CONSTRAINT fk_book_readings_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 13. reading_goals — books to finish in a year.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reading_goals (
  user_id     BIGINT UNSIGNED NOT NULL,
  year        SMALLINT UNSIGNED NOT NULL,
  target      SMALLINT UNSIGNED NOT NULL,
  updated_at  BIGINT UNSIGNED NOT NULL,
  deleted_at  BIGINT UNSIGNED NULL,
  server_seq  BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, year),
  KEY idx_reading_goals_seq (user_id, server_seq),
  CONSTRAINT fk_reading_goals_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- =====================================================================
-- Notifications and admin (not synced; read and written through the API)
-- =====================================================================

-- When the user last used the app (updated by sync at most every 10 minutes).
-- Drives the admin panel's "active users" count.
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMP NULL;


-- ---------------------------------------------------------------------
-- 14. announcements — messages an admin sends to all users or chosen ones.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS announcements (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  admin_id    BIGINT UNSIGNED NULL,                 -- NULL if that admin was deleted
  title       VARCHAR(120)    NOT NULL,
  body        VARCHAR(2000)   NOT NULL,
  audience    ENUM('all', 'selected') NOT NULL,
  created_at  TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_announcements_created (created_at),
  CONSTRAINT fk_announcements_admin FOREIGN KEY (admin_id) REFERENCES users (id) ON DELETE SET NULL
);


-- ---------------------------------------------------------------------
-- 15. announcement_recipients — one row per user an announcement went to.
--     This is the in-app inbox, so it is complete even when a push never
--     arrives. push_status: pending → sent / failed / no_device / skipped
--     (push not configured).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS announcement_recipients (
  announcement_id  BIGINT UNSIGNED NOT NULL,
  user_id          BIGINT UNSIGNED NOT NULL,
  read_at          TIMESTAMP       NULL,
  push_status      ENUM('pending', 'sent', 'failed', 'no_device', 'skipped') NOT NULL DEFAULT 'pending',
  PRIMARY KEY (announcement_id, user_id),
  KEY idx_recipients_user (user_id, read_at),
  CONSTRAINT fk_recipients_announcement FOREIGN KEY (announcement_id) REFERENCES announcements (id) ON DELETE CASCADE,
  CONSTRAINT fk_recipients_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 16. device_tokens — Firebase Cloud Messaging tokens of signed-in phones.
--     A token belongs to whoever signed in on that phone most recently.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS device_tokens (
  token         VARCHAR(255)    NOT NULL,
  user_id       BIGINT UNSIGNED NOT NULL,
  platform      ENUM('android', 'ios') NOT NULL,
  last_seen_at  TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at    TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (token),
  KEY idx_device_tokens_user (user_id),
  CONSTRAINT fk_device_tokens_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 17. export_tokens — one-time links for "Export my data". The app asks for
--     a link, the phone's browser opens it and downloads the file. A link
--     works once, for 10 minutes; only its SHA-256 hash is stored.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS export_tokens (
  token_hash  CHAR(64)        NOT NULL,
  user_id     BIGINT UNSIGNED NOT NULL,
  format      ENUM('json', 'xlsx') NOT NULL,
  expires_at  TIMESTAMP       NOT NULL,
  used_at     TIMESTAMP       NULL,
  created_at  TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (token_hash),
  KEY idx_export_tokens_user (user_id),
  CONSTRAINT fk_export_tokens_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- =====================================================================
-- Activity logs and app-wide settings (admin panel → Logs, Log settings)
-- =====================================================================

-- ---------------------------------------------------------------------
-- 18. app_settings — small app-wide settings an admin can change, stored
--     as JSON by key (e.g. "logs" → which log types are on, retention days).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app_settings (
  setting_key  VARCHAR(64)     NOT NULL,
  value        JSON            NOT NULL,
  updated_by   BIGINT UNSIGNED NULL,
  updated_at   TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (setting_key)
);


-- ---------------------------------------------------------------------
-- 19. activity_logs — who did what, when (src/server/logs.js).
--     category: security | admin | usage — each can be switched off.
--     user_id:  the account the event is about; actor_id: who did it (an
--     admin, for admin events). No foreign keys, so entries outlive deleted
--     accounts until the retention period removes them. details never holds
--     passwords, codes, tokens or anything a user wrote.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activity_logs (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  created_at  TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  category    ENUM('security', 'admin', 'usage') NOT NULL,
  event       VARCHAR(64)     NOT NULL,
  user_id     BIGINT UNSIGNED NULL,
  actor_id    BIGINT UNSIGNED NULL,
  email       VARCHAR(254)    NULL,                 -- snapshot, readable after the account is gone
  ip          VARCHAR(64)     NULL,
  user_agent  VARCHAR(255)    NULL,
  details     JSON            NULL,
  PRIMARY KEY (id),
  KEY idx_activity_logs_time (created_at),
  KEY idx_activity_logs_user (user_id, created_at),
  KEY idx_activity_logs_category (category, created_at)
);

-- A user removed this announcement from their own inbox. The row stays, so
-- the admin's recipient and read counts don't change.
ALTER TABLE announcement_recipients ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMP NULL;


-- ---------------------------------------------------------------------
-- 20. idempotency_keys — answers to requests sent with an Idempotency-Key
--     header (src/server/idempotency.js), so a retried request gets the first
--     answer instead of running twice. id is a SHA-256 of method, path and
--     key; request_hash of the caller and body. response_body is encrypted
--     (it can hold sign-in tokens). Deleted after expires_at by the daily
--     cleanup.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS idempotency_keys (
  id               CHAR(64)          NOT NULL,
  request_hash     CHAR(64)          NOT NULL,
  status           ENUM('pending', 'done') NOT NULL DEFAULT 'pending',
  response_status  SMALLINT UNSIGNED NULL,
  response_body    MEDIUMTEXT        NULL,
  expires_at       TIMESTAMP         NOT NULL,
  created_at       TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_idempotency_keys_expires (expires_at)
);


-- ---------------------------------------------------------------------
-- 21. transactions — money spent and money received (the app's Money →
--     Spent view). kind decides what category means:
--       expense  category = what it was for (food, rent, …)
--       income   category = where it came from (salary, freelance, …)
--     Categories are short slugs; the app holds their names and icons.
--     method is how it was paid or received (optional). owed_id links an
--     expense split with someone to the reminders row (kind = money) that
--     records their share.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS transactions (
  user_id       BIGINT UNSIGNED NOT NULL,
  id            CHAR(36)        NOT NULL,
  kind          ENUM('expense', 'income') NOT NULL,
  amount_minor  BIGINT UNSIGNED NOT NULL,
  currency      CHAR(3)         NOT NULL,
  category      VARCHAR(30)     NOT NULL,
  method        ENUM('cash', 'upi', 'card', 'bank', 'other') NULL,
  tx_date       DATE            NOT NULL,
  note          VARCHAR(300)    NOT NULL DEFAULT '',
  owed_id       CHAR(36)        NULL,
  updated_at    BIGINT UNSIGNED NOT NULL,
  deleted_at    BIGINT UNSIGNED NULL,
  server_seq    BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_transactions_seq (user_id, server_seq),
  KEY idx_transactions_date (user_id, tx_date),
  CONSTRAINT fk_transactions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 22. budgets — a monthly spending limit, every month, overall (category
--     'all') or for one expense category, in one currency.
--     id = '<currency>:<category>', e.g. 'INR:food'.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS budgets (
  user_id       BIGINT UNSIGNED NOT NULL,
  id            VARCHAR(40)     NOT NULL,
  category      VARCHAR(30)     NOT NULL,
  currency      CHAR(3)         NOT NULL,
  amount_minor  BIGINT UNSIGNED NOT NULL,
  updated_at    BIGINT UNSIGNED NOT NULL,
  deleted_at    BIGINT UNSIGNED NULL,
  server_seq    BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_budgets_seq (user_id, server_seq),
  CONSTRAINT fk_budgets_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 24. subscriptions — payments that repeat (Netflix, rent, a gym), the
--     app's Money → Subscriptions. Repeats every cycle_count cycles
--     ('week' | 'month' | 'year') from start_date, its first payment;
--     next_due is the payment still to come. trial_ends_on is set when it
--     started with a free trial (the first payment is taken that day).
--     Paying one adds a transactions row with subscription_id set.
--     (Numbered 24 though it sits here: it was added after crash_reports.)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id       BIGINT UNSIGNED NOT NULL,
  id            CHAR(36)        NOT NULL,
  name          VARCHAR(100)    NOT NULL,
  amount_minor  BIGINT UNSIGNED NOT NULL,
  currency      CHAR(3)         NOT NULL,
  category      VARCHAR(30)     NOT NULL,
  method        ENUM('cash', 'upi', 'card', 'bank', 'other') NULL,
  cycle         ENUM('week', 'month', 'year') NOT NULL,
  cycle_count   TINYINT UNSIGNED NOT NULL DEFAULT 1,
  start_date    DATE            NOT NULL,
  next_due      DATE            NOT NULL,
  trial_ends_on DATE            NULL,
  status        ENUM('active', 'cancelled') NOT NULL DEFAULT 'active',
  cancelled_on  DATE            NULL,
  note          VARCHAR(300)    NOT NULL DEFAULT '',
  updated_at    BIGINT UNSIGNED NOT NULL,
  deleted_at    BIGINT UNSIGNED NULL,
  server_seq    BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_subscriptions_seq (user_id, server_seq),
  CONSTRAINT fk_subscriptions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- A payment of a subscription (see 24).
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS subscription_id CHAR(36) NULL;


-- ---------------------------------------------------------------------
-- 25. feedback — ideas, bug reports and other messages sent from the app
--     (Settings → Send feedback; src/server/feedback.js), read on the
--     admin Feedback page. status: new → read → done. App version and
--     phone model only when the user leaves that switch on. An admin's
--     reply goes to the user's inbox as an announcement and is kept here
--     too (reply, replied_at, replied_by). Deleted with the account.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS feedback (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id         BIGINT UNSIGNED NOT NULL,
  kind            ENUM('idea', 'bug', 'other') NOT NULL,
  message         VARCHAR(2000)   NOT NULL,
  status          ENUM('new', 'read', 'done') NOT NULL DEFAULT 'new',
  app_version     VARCHAR(20)     NULL,
  version_code    INT UNSIGNED    NULL,
  android_version VARCHAR(20)     NULL,
  device          VARCHAR(120)    NULL,
  reply           VARCHAR(1500)   NULL,
  replied_at      TIMESTAMP(3)    NULL,
  replied_by      BIGINT UNSIGNED NULL,
  created_at      TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_feedback_status (status, created_at),
  CONSTRAINT fk_feedback_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 23. crash_reports — crashes sent by the app (src/server/crashes.js). One
--     row per distinct crash in a version, counted in occurrences. Nothing
--     links a row to a user; emails and long numbers are removed from the
--     text before it is stored. Deleted 90 days after last seen.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS crash_reports (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  fingerprint      CHAR(64)        NOT NULL,
  source           ENUM('js', 'native') NOT NULL,
  error_name       VARCHAR(120)    NOT NULL,
  message          VARCHAR(500)    NOT NULL DEFAULT '',
  stack            TEXT            NOT NULL,
  app_version      VARCHAR(20)     NOT NULL,
  version_code     INT UNSIGNED    NOT NULL,
  android_version  VARCHAR(20)     NOT NULL DEFAULT '',
  device           VARCHAR(120)    NOT NULL DEFAULT '',
  occurrences      INT UNSIGNED    NOT NULL DEFAULT 1,
  first_seen_at    TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at     TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_crash_reports_fingerprint (fingerprint),
  KEY idx_crash_reports_seen (last_seen_at)
);


-- ---------------------------------------------------------------------
-- 26. Answering announcements. An announcement is a plain message, a poll
--     (2–5 options, one vote each) or a question (users reply privately;
--     replies land on the admin Feedback page, feedback.announcement_id).
--     closes_at: optional end for voting and replies. Anyone it was sent
--     to can react with one emoji.
-- ---------------------------------------------------------------------
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS kind ENUM('message', 'poll', 'question') NOT NULL DEFAULT 'message';
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS options JSON NULL;
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS closes_at TIMESTAMP NULL;
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS announcement_id BIGINT UNSIGNED NULL;

-- One row per user per announcement they reacted to or voted on.
CREATE TABLE IF NOT EXISTS announcement_responses (
  announcement_id  BIGINT UNSIGNED NOT NULL,
  user_id          BIGINT UNSIGNED NOT NULL,
  reaction         VARCHAR(16)     NULL,
  choice           TINYINT UNSIGNED NULL,
  updated_at       TIMESTAMP(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (announcement_id, user_id),
  CONSTRAINT fk_responses_announcement FOREIGN KEY (announcement_id) REFERENCES announcements (id) ON DELETE CASCADE,
  CONSTRAINT fk_responses_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------
-- 27. routines — spending that happens on set days without a bill (the bus
--     to college, a daily chai). The app adds an expense for each trip by
--     itself on those days (days: 7 characters, Sunday first, "1" = on),
--     times_per_day each; the user only fixes the days that differ. Each
--     added expense has an id worked out from the routine, day and trip,
--     so two phones add the same entry and a deleted one stays deleted.
--     paused: nothing is added. Deleted with the account.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS routines (
  user_id       BIGINT UNSIGNED NOT NULL,
  id            CHAR(36)        NOT NULL,
  name          VARCHAR(100)    NOT NULL,
  amount_minor  BIGINT UNSIGNED NOT NULL,
  currency      CHAR(3)         NOT NULL,
  category      VARCHAR(30)     NOT NULL,
  method        ENUM('cash', 'upi', 'card', 'bank', 'other') NULL,
  days          CHAR(7)         NOT NULL,
  times_per_day TINYINT UNSIGNED NOT NULL DEFAULT 1,
  start_date    DATE            NOT NULL,
  status        ENUM('active', 'paused') NOT NULL DEFAULT 'active',
  updated_at    BIGINT UNSIGNED NOT NULL,
  deleted_at    BIGINT UNSIGNED NULL,
  server_seq    BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, id),
  KEY idx_routines_seq (user_id, server_seq),
  CONSTRAINT fk_routines_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);


-- ---------------------------------------------------------------------
-- 28. diary_entries — the Diary tab: one short daily check-in per day
--     (the app's Diary section, inspired by "5 Types of Wealth"). Keyed by
--     the day, so two devices editing the same day update one record.
--       day_rating   1–5 mood, NULL when the day wasn't rated
--       tension/win/gratitude  the three prompts' free text — personal, so
--         stored encrypted (src/server/crypto.js), like life lessons
--       *_tags       the quick-pick chips for each prompt, kept readable
--         (JSON) so the app can tally them in its monthly reflections
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS diary_entries (
  user_id       BIGINT UNSIGNED NOT NULL,
  entry_date    DATE            NOT NULL,
  day_rating    TINYINT UNSIGNED NULL,
  tension_enc   TEXT            NOT NULL,
  tension_tags  JSON            NOT NULL,
  win_enc       TEXT            NOT NULL,
  win_tags      JSON            NOT NULL,
  gratitude_enc TEXT            NOT NULL,
  grat_tags     JSON            NOT NULL,
  updated_at    BIGINT UNSIGNED NOT NULL,
  deleted_at    BIGINT UNSIGNED NULL,
  server_seq    BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, entry_date),
  KEY idx_diary_entries_seq (user_id, server_seq),
  CONSTRAINT fk_diary_entries_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
