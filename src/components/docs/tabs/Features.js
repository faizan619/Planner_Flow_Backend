import { C, Code, Lead, List, Note, P, Section, Steps, Table } from "../ui";

export default function Features() {
  return (
    <>
      <Lead>Reminders, money, the journal, books, export and the app’s settings, and how each is built.</Lead>

      <Section id="reminders" title="1. Notebook: notes and money">
        <P>
          The <strong>Notebook</strong> tab holds three things, switched with cards at the top: Notes, Money and the Journal
          (section 2). Its route is still <C>/reminders</C>, so reminder notifications and quick add keep working.
        </P>
        <List>
          <li><strong>Notes</strong>: text, optional reminder time, done. The page groups open notes as Overdue, Today, Upcoming and Anytime (no time), each with a relative time such as “in 2 h” that updates every minute; done notes fold away under a “Done” button.</li>
          <li><strong>Money</strong>: person, amount, I owe / owed to me, what for, settled. Totals add up unsettled entries per currency. The page shows a net-balance card (owed to you minus you owe, with a bar splitting the two) and groups open entries by person, each with a coloured initial and their balance (<C>moneyByPerson</C> in <C>src/lib/reminders.js</C>).</li>
          <li><strong>Daily spending (routines)</strong>: Money → Income &amp; expenses → Daily spending. A routine (“Bus to college, ₹10, Mon–Sat, 2 times a day”) makes the app add those expenses by itself each day it opens (and days missed, up to a week back), once the phone has synced. Each entry’s id is a version-8 UUID worked out from the routine, day and trip (<C>routineEntryId</C> in <C>src/lib/routines.js</C>), so two phones add the same entry, and a deleted or skipped one stays deleted; its updatedAt is the start of its day, so a user’s edit always wins. “Skip today” removes the day’s entries; pausing stops new ones. Synced as <C>routines</C> (<C>database/schema.sql</C> section 27).</li>
          <li><strong>Evening reminder</strong> (off until turned on, on the Daily spending screen): “Spent anything today?” every day at a chosen time, with up to three buttons for the user’s own most-added expenses (not routine entries). A button opens the app and adds that expense for today with Undo; the notification itself opens a new expense. Kept on the phone (<C>planMoneyCheckIn</C> in <C>src/lib/notifications.js</C>).</li>
          <li>Amounts are stored as whole <strong>paise</strong> (₹250.50 → 25050), so totals never pick up rounding errors, and shown with Indian grouping (₹1,00,000).</li>
        </List>
      </Section>

      <Section id="journal" title="2. Life lessons journal">
        <List>
          <li>Title, text (up to 5,000 characters), date and tags (lower-case, up to 10).</li>
          <li>Search matches every word across title, text and tags; tag chips filter; “On this day” shows lessons from today’s date in earlier years. All of this runs on the phone.</li>
          <li>Shown in Notebook → Journal (<C>components/journal/JournalPanel.js</C>): counts (lessons, this month, tags), a “lesson to revisit” card that picks an older lesson (30+ days) and changes once a day, “On this day” memories, and a timeline grouped by month with a coloured date block and tag chips (<C>groupByMonth</C>, <C>journalStats</C>, <C>lessonToRevisit</C> in <C>src/lib/lessons.js</C>).</li>
        </List>
        <Note type="good" title="Encrypted at rest">
          The server stores title and text with AES-256-GCM (<C>src/server/crypto.js</C>) using <C>ENCRYPTION_KEY</C>. The user
          id, lesson id and field name are bound into each value, so encrypted text copied into another row or account can’t be
          decrypted there; such a row is withheld instead of shown. Tags stay readable for filtering.
        </Note>
      </Section>

      <Section id="books" title="3. Book tracker and import">
        <P>
          A <strong>book</strong> (title, author, genres) can have several <strong>readings</strong> (Sr No, type, status, start, end,
          rating), so a re-read is Read #2 of the same book. A <strong>reading goal</strong> is set per year. A book can have up to 5
          genres, picked as chips with suggestions from the library; they’re kept comma-separated in the one <C>genre</C> field
          (“Self-help, Business”, 60 characters), so sync, export and import are unchanged, and stats count the book in each genre
          (<C>src/lib/genres.js</C>). Adding a book also suggests genres for it: a second after the title (and author) stop changing, the
          phone asks Open Library for the book’s subjects and keyword rules turn them into plain genres (“Self-help, Psychology”); a
          novel gets no factual genres, stray tags are dropped, and a title-only retry only trusts results by the typed author. When
          editing a book this runs only on “Suggest genres”.
        </P>
        <P>
          The Books page opens with the year’s goal: books finished, progress, a marker for where an even pace would be, and a line
          such as “2 books ahead of schedule” (<C>goalPace</C> in <C>src/lib/books.js</C>). Below are a “Reading now” list with how many days
          each book has run, the books-per-month shelf, “What you read” (the year’s genres as a coloured strip with a bar per genre, and
          the formats as tiles; <C>components/books/WhatYouRead.js</C>), and the library with a search box (every typed word must appear in the title, author or genres, any order; <C>matchesBookSearch</C>) and filter chips whose counts follow the search. Books get a made-up
          cover: a colour picked from the title (always the same one) and its initials (<C>src/lib/initials.js</C>, <C>components/Tiles.js</C>).
        </P>
        <P>
          <strong>Real covers.</strong> On a book’s page (tap the cover) or when adding a book, “Find cover” searches{" "}
          <strong>Open Library</strong> straight from the phone, never through our server, with only the title and author (title alone if
          that finds nothing). It shows the best match’s cover plus covers of its other editions, up to 12, and the user picks one or “No
          cover”. The book keeps the cover number (<C>books.cover_id</C>, synced); the image loads from <C>covers.openlibrary.org</C> and
          the phone caches it, with the made-up cover underneath while loading, offline or if it fails. No automatic lookups, since Open
          Library asks apps not to bulk-download (<C>src/lib/covers.js</C>, <C>components/books/CoverPicker.js</C>).
        </P>
        <P>
          <strong>Own photo.</strong> The same picker can use a photo from the gallery or camera (<C>expo-image-picker</C>), cropped to the
          cover shape and shrunk to 600 px (<C>expo-image-manipulator</C>, about 50–120 KB). It stays on the phone only: saved as{" "}
          <C>book-covers/&lt;bookId&gt;.&lt;time&gt;.jpg</C> in the app’s private folder, never synced or exported, shown before the Open
          Library cover, deleted on sign out, and photos of deleted books are cleaned up on the next app start (<C>src/data/localCovers.js</C>).
        </P>
        <Table
          head={["Rule", "Where it’s enforced"]}
          rows={[
            ["End date can’t be before start date", "Phone form and server (src/server/books.js)"],
            ["Rating (1–5) only when the status is Completed", "Phone form and server"],
            ["A planned book has no end date", "Phone form and server"],
            ["Same title + author (ignoring case and spaces) = same book", "Adding a book and importing"],
          ]}
        />
        <Steps>
          <li>Books → Import → pick an .xlsx or .csv file. The file goes to <C>POST /api/v1/books/import/preview</C>.</li>
          <li>The server reads it (<C>src/server/bookImport.js</C>): finds columns by name (Sr No, Book Title, Author, Genre, Type, Start Date, End Date, Status, Rating and common variants), reads Excel dates and DD/MM/YYYY text, understands words like Kindle or done, and checks every row. Nothing is saved.</li>
          <li>The phone shows ready rows and rows with problems (by spreadsheet row number).</li>
          <li>Import: the phone groups rows into books (matching books you already have), numbers re-reads, skips rows already imported, saves to its database, and syncs.</li>
        </Steps>
        <P>Stats for a year count readings completed that year: per month, by genre and type, average rating, re-reads.</P>
      </Section>

      <Section id="export" title="4. Export my data">
        <Steps>
          <li>Settings → Your data → Excel or JSON calls <C>POST /api/v1/export/link</C>.</li>
          <li>The server returns a one-time link valid for 10 minutes (only a hash of it is stored) and the phone opens it in the browser.</li>
          <li><C>GET /api/v1/export/download?token=…</C> builds the file and the browser saves it to Downloads. A second use shows “expired”.</li>
        </Steps>
        <P>
          Excel has a sheet each for Books (tracker columns, so it imports back), Reading goals, Habits, Habit marks, Weekly tasks,
          Motivation, Notes, Money, Life lessons and Inbox. JSON is the complete backup.
        </P>
      </Section>

      <Section id="settings" title="5. Settings, theme and PIN lock">
        <Table
          head={["Setting", "How it works"]}
          rows={[
            ["Name, week start, time zone, currency", <>Saved on the server with <C key="m">PATCH /api/v1/me</C> (needs internet)</>],
            ["Theme: System / Light / Dark", "Stored on the phone; applied app-wide with Appearance.setColorScheme"],
            ["Reminder times", "Stored on the phone (reminders are scheduled there)"],
            ["Sign out", "Syncs first, warns about unsent changes, stops reminders and push, deletes the phone’s copy"],
            ["Delete my account", "Password needed; deletes everything on the server (cascade) and the phone"],
          ]}
        />
        <P><strong>PIN lock</strong> (<C>src/lock</C>, rules in <C>src/lib/lock.js</C>):</P>
        <List>
          <li>4–6 digits, typed twice. Only a salted SHA-256 of it is kept, in SecureStore; it never leaves the phone.</li>
          <li>Locks when the app opens and when it comes back after 30+ seconds away.</li>
          <li>5 free tries, then waits of 30 s, 1 min, 2 min… up to 15 min, even across restarts.</li>
          <li>“Forgot PIN?” signs out; signing back in with the password removes the PIN.</li>
        </List>
      </Section>

      <Section id="nav" title="6. Navigation and small touches">
        <List>
          <li>Floating pill tab bar: the active tab grows into a labelled chip. <C>MODERN_NAV</C> in <C>src/config/ui.js</C> switches back to the classic bar.</li>
          <li>Swipe between tabs: right-to-left goes to the next tab (Week → Dashboard → Notebook → Books), left-to-right goes back; the pages sit side by side, like Instagram, so while swiping you see the current page and the next one moving together; on release it springs to the nearest page, or the next one on a quick flick (past the first or last tab it only stretches a little). Pages are drawn ahead of time, so there’s no blank flash. Only clearly sideways swipes count (<C>src/lib/swipe.js</C>, <C>components/nav/PagerTabs.js</C>, a small pure-JS tab navigator), so scrolling and taps aren’t affected.</li>
          <li>Quick add (+) actions: Weekly motivation, New habit, Weekly task, Reminder note, Money entry, Life lesson, Add book.</li>
          <li>Quick add (+): opens the right form on its tab by navigating with <C>?add=habit&amp;t=…</C>; <C>t</C> makes every tap a new request.</li>
          <li>Every pop-up sheet closes on a tap outside it, on ✕, or with Back. Password fields have a show / hide eye.</li>
        </List>
        <Code>{`Planner_Flow/src/config/ui.js
export const MODERN_NAV = true;   // false = classic bottom tabs, no quick add`}</Code>
      </Section>
    </>
  );
}
