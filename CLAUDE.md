# VeeCare Staffing Solutions — Hours & Invoicing App

Internal workforce app for VeeCare Staffing Solutions PH. Contractors clock in/out,
request leave and attendance corrections, and request invoices; admins approve
everything and issue invoices billed to CVS Homes.

---

## Critical conventions — read before writing any code

### 1. Two files must stay in sync
- **`index.html`** — the real app. Supabase-backed. This is what deploys.
- **`demo.html`** — a standalone, no-login demo with an in-memory mock DB and a
  "View as" role switcher. Used for showing the client and for testing.

**Every feature/fix ships in BOTH files, identically.** The JS is largely
duplicated between them; `demo.html` swaps the Supabase client for a mock.
A change landed in only one file is a bug.

### 2. Single-file architecture (deliberate)
Both are single HTML files: markup + `<style>` + one big `<script>`. No build
step, no framework, no bundler. Vercel serves `index.html` directly.

Don't "modernize" this into a framework/build pipeline unless explicitly asked.
It's intentional — the owner edits and deploys without a toolchain.

### 3. SQL migrations are run by hand
Migrations live as numbered `veecare_migration_NNN.sql` files. The owner pastes
them into the **Supabase SQL editor** manually. There is no migration runner.

- Always write migrations as **idempotent** (`add column if not exists`,
  `drop policy if exists` before `create policy`).
- Always **backfill** when adding a column that existing rows need.
- Never assume a migration has been run — new columns need safe fallbacks in the
  JS mappers (see `holidayRate` falling back to `rate`).
- **A migration that creates a table must also grant access to it.** From
  2026-10-30 Supabase no longer auto-grants new `public` tables to the Data API;
  without a grant every read and write fails with "permission denied". The 12
  tables that existed before that date keep their grants. In the same migration:
  ```sql
  alter table public.new_table enable row level security;
  grant select, insert, update, delete on public.new_table to authenticated;
  grant select, insert, update, delete on public.new_table to service_role;
  ```
  No `anon` grant — the app only talks to the database after sign-in. RLS
  policies still decide which rows each user sees; the grant only opens the door.

---

**Changing owners?** Follow `docs/HANDOVER.md` step by step — transfer the GitHub repo,
Vercel project and Supabase project; never rebuild them.

---

## Stack
- **Frontend**: single-file HTML/CSS/vanilla JS
- **Backend**: Supabase (Postgres + Auth + RLS)
- **Hosting**: Vercel, deployed from GitHub
- **Auth**: Supabase email/password. Employees log in with full email
  `@veecarestaffingsolutions.com`.

---

## Data model (Supabase)

| Table | Purpose |
|---|---|
| `profiles` | Employees + admins. Rate, pay basis, cutoff config, leave balances, termination |
| `time_entries` | Clock in/out, lunch, pauses. Soft-deleted via `deleted_at` |
| `leave_requests` | VL/SL/EL. `status` pending/approved/rejected/**cancelled**. Full or partial-day. `excluded_dates` = days the range does not charge. `balance_deducted` = what actually came off. `is_backfill` marks pre-system leave. **EL is NOT credited** — only VL/SL draw down a balance (see `LEAVE_BALANCE_FIELDS`) |
| `coa_requests` | Attendance correction requests |
| `holidays` | Company-wide or per-employee. Paid/unpaid, hours. **Paid holidays apply to everyone ticked — no regularization gate** (owner, 2026-09-14). The admin’s Paid/Unpaid switch is the only control, so `saveHoliday()` confirms the pay consequence in plain words before writing: the form defaults to Paid · 8 hrs · All employees, and one missed switch once paid every contractor for a day nobody worked |
| `invoices` | Invoice snapshots + workflow state |
| `invoice_line_items` | Allowances / incentives / deductions per invoice |
| `org_settings` | Single pinned row (`id = 1`). Company-wide holiday multipliers |
| `leave_balance_adjustments` | Audit of every manual balance edit. **Admin-only (RLS)** |
| `leave_year_snapshots` | Prior-year balances kept for the annual reset. **Admin-only (RLS)** |

### Migration history
`veecare_migration.sql` is the base; then 003–025 in order.
Notable: 007 termination · 008 line items + request flow · 009 request concern
note · 010 employee-proposed allowances · 011 leave hours · 012 separate holiday rate
· 013 holiday multipliers + holiday types · 014 admin balance adjustment + audit,
pre-system backfill, year snapshots · 015 yearly leave allocations
· 016 the 1.5× third holiday type, and **removal** of EL credits · 017 working-day-only
leave ranges + retraction of approved leave · 018 `cancel_own_leave()` so employees
can retract their own · 019 the `custom` holiday type carrying its own multiplier · 020 reverses 017’s
holiday-inside-leave exemption · 021 `holiday_off_hours` — premiums move to WORKED hours
· 022 surfaces holiday pay hidden inside pre-019 invoices · 023 relabels old-model
one-off day-off pay · 024 `semimonthly` cutoff frequency · 025 signup approval + the `profiles` write guard.

### Accounts: signup approval and the `profiles` guard (migration 025)

Self-signup ("Create account") makes a **pending** account: it cannot sign in,
clock in, file leave/COA or request an invoice until an admin approves it under
**Employees → Waiting for approval**. It was "Owner approves later" in name only
until 2026-10-12, when Joanne mistyped her sign-in email (`joanee@` for
`joannee@`), signed up with the typo and clocked in on both accounts — two
"Joanne Marie Espejon" rows on the Overview. The panel flags a pending name that
matches an existing employee (`byName` equality) as a probable duplicate.

Pending accounts live in `D.pendingUsers`, never `D.users` — one filter in
`hydrate()` keeps them out of every roster, picker, payroll row and head-count.

⚠️ The real control is server-side. Before 025 both `profiles` policies scoped
the row but not the columns, so any employee could write their own `role`,
`rate` or balances, and anyone with the public anon key could sign up as an
admin. The `guard_profile_write()` trigger now:
- on a non-admin INSERT forces every pay/access/leave column to the new-hire
  default and sets `pending_approval` — **a new profile column that carries pay
  or access must be added to that list**;
- on a non-admin UPDATE keeps every column except `timezone` (a whitelist, so a
  new column is protected by default).
Admins, the SQL editor and `SECURITY DEFINER` functions (`cancel_own_leave()`)
pass through. `is_active_member()` gates the employee insert policies on
`time_entries`, `leave_requests`, `coa_requests` and `invoices`.

### Twice-a-month cutoffs (`semimonthly`, migration 024)

`cycle_frequency` is `biweekly` | `monthly` | `semimonthly`. Semimonthly uses the
anchor's day-of-month folded into 1..15 as the first start and +15 as the second:
anchor on the 1st → 1–15 / 16–end of month; the 11th or 26th → 11–25 / 26–10. A
cutoff ends the day before the next starts, and the end is NOT weekend-trimmed
(the label is the date the client quotes). `monthly_salary` stays a per-MONTH
figure; `cycleSalary(u)` halves it for a semimonthly person, so 25,000/mo bills
12,500 per cutoff. Every screen that seeds a salary goes through it — don't read
`u.monthlySalary` directly for an invoice amount. Tests: `tests/test-semimonthly.cjs`.

### Leave balances
`vl_balance` / `sl_balance` on `profiles` hold **remaining days** (not the annual
allocation). Emergency Leave has no balance at all — see below. Both draw down
through a single helper,
`drawDownLeaveBalance(user, type, days)` — used by both `approveLeave()` and the
pre-system backfill, so approval and backfill can never diverge. It clamps at 0
and is a no-op for an unrecognised type.

The app went live mid-2026, so balances started too high — staff had already
taken leave outside the system. Two admin tools fix that, both under
**Employees → Leaves**: *Adjust* sets the remaining days (reason required, every
change written to `leave_balance_adjustments`), and *Past leave* files the
pre-system leave itself as an already-approved, `is_backfill`-flagged record so
it shows in history and draws the balance down normally.

### Leave covers WORKING days only (migration 017)

A leave is filed as `from..to`, but the range is not the same as the days it
charges. One thing takes a date back out, resolved in `leaveCoversDate()`:

- **`excludedDates`** — days the filer un-ticked in the modal. Weekends inside a
  multi-day range come pre-un-ticked. A **single-day** request is never trimmed:
  a lone Saturday was filed deliberately by someone who works Saturdays.

`leaveDayEquivalent()`, `getApprovedLeaveOn()` and every day count on screen go
through that one helper. Do not reduce any of them to a plain `from <= d <= to`
range check — that was the bug. Filing Fri Sep 4 → Mon Sep 7 charged **4 days**
and credited **8 leave hours on the Saturday and Sunday**; since paid time off
consumes the cap, those 16 phantom hours also displaced 16 hours of real worked
pay. The employee lost twice.

### Retracting leave

| State | Who | What happens |
|---|---|---|
| `pending` | the employee | hard-deleted — the admin never acted on it |
| `approved`, not yet started | the employee | same, but through `cancel_own_leave()` |
| `approved`, already started | **admin only** | flips to `cancelled`, balance returned, reason required |

An approved leave already moved a balance, so it is kept and flagged rather than
deleted. Cancelling is **blocked while an invoice covers the dates** — that needs
an invoice revision, not a quiet balance edit.

`cancelLeaveBlockReason(leave, by)` is the ONLY place that decides whether a
cancellation is allowed — the button, the modal and the write all read it, so a
button can never appear and then refuse. The write re-checks anyway; an invoice
can land while the page sits open.

⚠️ An employee’s cancellation goes through the **`cancel_own_leave()`** Postgres
function, not direct writes. They must never write `profiles.vl_balance`, and a
client-side guard on something that moves payroll numbers is a hint, not a
control. The function re-checks ownership, the not-yet-started rule and the
invoice guard server-side. `demo.html`’s mock `rpc()` mirrors it deliberately —
if the demo allowed what production refuses, the demo would be lying.

⚠️ The refund is always `balance_deducted`, **never a fresh day count**.
`drawDownLeaveBalance()` clamps at zero, so a clamped deduction took less than
the dates imply and recomputing would invent credits. That is the whole reason
the column exists — it returns `{ error, deducted }` for this.

**Annual reset** (Employees → *Annual leave reset*) closes a year: it archives
every balance into `leave_year_snapshots`, then restores each person to their
yearly entitlement from `leaveAllocations()` (company default in `org_settings`,
per-employee override on `profiles`, NULL = inherit). The snapshot is written
FIRST and aborts the run on failure — losing closing balances is unrecoverable.
Re-running the same year is a no-op via UNIQUE (user_id, leave_year).
Prior-year balances render only in the admin balance modal and are admin-only
at the database level.

⚠️ Only `013`–`016` exist as files in `migrations/`. Everything before them was
never handed over — treat the **live Supabase schema as the source of truth**.

---

## Core domain logic

### `computeInvoice(user, start, end)`
**The single source of truth for invoice math.** Both the admin builder and the
employee request flow call it. Change it and everything downstream follows.

### The holiday rule (owner, 2026-09-14) — read this before touching holiday pay

```
paid holiday, NOT worked  →  holiday.hours at the PLAIN rate      (holidayOffHours)
paid holiday, WORKED      →  hours worked at that type’s premium  (the four holiday buckets)
unpaid holiday, worked    →  plain rate, like any other day
```

It used to be the other way round: the premium multiplied the *unworked* day,
and working on a holiday earned nothing extra because the time entry simply won.
HR: *“paid as normal pay if they did not clock in… if they clock in during a US
holiday they are eligible for double.”* So **the four premium buckets
(`holidayHours` / `specialHolidayHours` / `restDayHolidayHours` /
`customHolidayHours`) hold hours WORKED on a holiday**, and the day off has a
bucket of its own, `holidayOffHours`, paid at `rate` (migration 021). Every
label says “WORKED” or “NOT WORKED” for this reason. Don’t move the premium
back onto the unworked day.

Invoices issued before 2026-09-14 were computed under the old model and stay
as issued — a fresh recompute of one of those periods will legitimately differ,
and the review banner will say so.

Per-day precedence for a day with **no** entry — do not reorder:
```
approved leave  >  paid holiday  >  unpaid absence
```

⚠️ **There is no exception for holidays.** Migration 017 briefly made a paid
holiday inside approved leave pay as a HOLIDAY and keep the leave credit; HR
confirmed on 2026-09-03 that the contractors have no such benefit, and migration
020 reversed it. A holiday landing inside approved leave is **leave**: the credit
is consumed and it pays the plain rate, no premium. `leaveCoversDate()` checks
`excludedDates` only. **Don’t re-add a holiday check there** without HR asking.

- Full-day leave credits `STANDARD_DAY_HOURS` (8); partial-day credits its stored hours.
- `workedHours` in the result is *every* hour worked, on any kind of day;
  `regularHours` is the plain-rate subset. The context strip reads the first.
- Hours above the employee's `capHours` become `excessHours` (shown, not billed).

**Paid time off consumes the cap.** Approved leave *and* paid holidays come OUT
of the cutoff's approved hours, not on top of them:

```
paidTimeOff = leaveHours + holidayOffHours + (every hours-WORKED-on-a-holiday bucket)
billable    = min(ordinaryWorked, capHours - paidTimeOff)
excess      = max(0, ordinaryWorked - (capHours - paidTimeOff))
```

Hours worked on a holiday are real hours against the cap, so they sit in
`paidTimeOff` too: 72 ordinary + 8 on a holiday fills an 80-hour cap exactly,
and an 81st ordinary hour spills to excess.

An 80-hour cutoff with one 8-hour VL day bills **72 regular + 8 leave = 80** —
never 79 + 8 = 87. Before this rule the admin was correcting every such invoice
by hand. Holidays behaved differently (credited on top) until the owner
confirmed on 2026-08-17 that they should count the same way — **don't revert
holidays to on-top.**

`leaveHours` / `holidayHours` are themselves **never clamped** to the cap. They
come in whole half/full days (4h, 8h, …) set by the time off actually taken, so
trimming them would misstate it. Only the room left for *worked* hours shrinks.

### Rates — three distinct concepts
- **Regular rate** — shared by Regular, Overtime, and Leave.
- **Holiday rate** — **independent**, and *derived from a multiplier*, never typed
  per invoice. *Never re-merge holiday rate with the regular rate.*

  Two holiday types, each with its own premium (migration 013):

  | Type | `holidays.holiday_type` | Default |
  |---|---|---|
  | Regular holiday | `regular` | 2.0× |
  | Special non-working day | `special` | 1.3× |
  | Special holiday | `special_rest_day` | 1.5× |
  | One-off rate for a single date | `custom` | `holidays.multiplier` |

  A `custom` holiday skips that table entirely: its rate lives on the holiday row
  (`holidays.multiplier`) and pays `rate × multiplier`. It is a fourth *type*, not
  an override on the other three, because the invoice keeps **one bucket per
  rate** so each rate prints as its own auditable line — an override would put two
  rates inside one bucket, which no single line can state honestly.

  ⚠️ One cutoff can therefore print ONE custom rate. Two `custom` holidays with
  DIFFERENT multipliers in the same period set `customHolidayConflict`, and the
  admin is warned. **Do not “fix” that by averaging them** — a blended rate is
  unauditable. The real fix, if it ever becomes common, is per-holiday invoice
  lines. Custom hours are deliberately **not** hand-editable on the invoice: the
  rate belongs to the date, and a typed copy only lets the two disagree.

  Resolution order for the three standard types, implemented **only** in
  `holidayMultipliers(user)` — never
  duplicate it: the employee's own `profiles.*_holiday_multiplier` (NULL =
  inherit) → `org_settings` → the statutory constants. Per-person overrides
  remain on top of the three standard types.

  `computeInvoice` returns every bucket with its rate already multiplied out,
  and the invoice prints them as **separate rows** so each rate is auditable.
  Since 2026-09-14 those buckets are hours *worked* on the holiday — see
  **The holiday rule** above.

  `approvedUnchanged` must compare **every** bucket. It once checked only the
  regular pair, so an admin editing just the special figures got a silent
  auto-complete the employee never saw.

  HR sets the company rates under **Holidays → Company holiday rates** and
  per-person overrides under **Employees → Edit pay**. Nothing about holiday pay
  should require editing an invoice by hand.
- **Monthly basis** — fixed salary, doesn't multiply by hours; holiday/leave add on top.

### Invoice workflow
```
employee requests → requested ─┐
                               ├→ sent → acknowledged
admin creates    → draft ──────┘    ↑        │
                                    └── disputed (revise & re-send)
```

**Auto-complete rule:** when an admin approves a `requested` invoice **without
changing anything**, it goes straight to `acknowledged` — the employee's request
was their sign-off. If the admin changes *anything* (hours, rates, line items,
dates) OR the employee raised a concern, it goes to `sent` and needs their
acknowledgement. See `sameLineItems()` and the `approvedUnchanged` check.

### Employee request flow (3 steps)
1. **Review your hours** (`emp-hours-modal`) — editable Regular/OT/Holiday/Leave,
   pre-filled from real data. **Rate is locked** — employees never set pay rates.
2. **Preview invoice** — rendered invoice + optional allowances + optional concern
   note. Can go "← Back to hours" without losing anything.
3. **Submit** → lands as `requested` for admin review.

Rules: only the **most recently completed** cutoff is requestable; **one request
per cutoff**; **no withdrawal** after submitting.

---

### An open shift expires (migration-free, `MAX_OPEN_SHIFT_HOURS`)

`activeEntry()` deliberately ignores the calendar date so an 8pm→5am shift stays
live past midnight. That needs an **upper bound**. Without one, a shift somebody
forgot to close stayed active forever — and because today’s shift sorts ahead of
it while open, nothing looked wrong until they clocked out:

```
after clocking out,  active is: stale   (should be: null)
dashboard says: "Clocked in since 9:00 AM on Mon, Aug 31 (overnight shift)"
```

Three symptoms, only one ever reported: the dashboard flips back to Clocked in,
the Clock out button returns, and **the next clock-in is refused** with "You are
already clocked in" — stranding the employee until an admin force-closed the row.
The date in that message is the tell.

Past 20 hours an entry stops counting as active and is surfaced instead:
`staleOpenEntries()` drives the employee banner and the admin "unfinished" badge.
Don’t remove the bound to "support long shifts".

### Long shifts are confirmed, never silently recorded (`LONG_SHIFT_HOURS` = 12)

Past 12 hours an open shift is more likely a forgotten clock-out than real work.
Between June and October 2026, 28 finished shifts ran past it: at least five were
an admin **force clock-out saved with the pre-filled "now"** (Diane, 21 Oct:
16.86 hrs; one HR test shift: 73 hrs), the rest mostly people who forgot and
clocked out whenever they next opened the app. Both doors now stop and ask:

- **Force clock-out** defaults to clock-in + 8h (not now) once a shift is past 12h,
  shows a live "This records N hours" line, and the confirm states the hours.
- **Employee clock-out** past 12h opens the long-shift modal: "I worked until
  now" or enter the real end time. An earlier time can only lower their hours,
  so letting them set it is safe. `earliestClockOut()` stops it landing before a
  lunch or pause that already ended.
- Anything that still gets through is flagged **⚠ long shift** on All timesheets.

`hoursIfClosedAt(entry, iso)` is the one place that predicts the hours a close
will record — both previews use it. Tests: `tests/test-long-shift.cjs`.

A shift still open is **present**, not absent, on both timesheets ("Still
working" / "No clock-out"); it adds no hours until closed
(`tests/test-open-shift-not-absent.cjs`).

### Stale screens must not overwrite a shift (`startLunch`, `endLunch`, `resyncEntry`)

There is no realtime sync, so a page left open shows the shift as it was when
loaded. On 2026-11-11 Mari (in 8:50 PM Nov 10, lunch 2:29–3:10 AM) clicked
**Start lunch break** at 6:00 AM on a page still open from before her lunch. The
write replaced her finished lunch's start with 6:00 AM (after its 3:10 end) and
left the shift open; an admin later force-closed it at the clock-in + 8h default
(4:50 AM), and the backwards lunch counted as −170 min, so the shift showed
10.82 hrs. Now:
- the lunch writes are conditional (`.is('lunch_start', null)` /
  `.is('lunch_end', null)` and `status = 'in-progress'`); when nothing matches,
  the screen re-reads the row (`resyncEntry`) and says it was out of date;
- `lunchMinutes()` never goes below 0, so a bad row can never add pay;
- `earliestClockOut()` also respects a lunch start.
Tests: `tests/test-lunch-stale.cjs`.

### Password reset (`sendPasswordReset`)

The screen stays neutral about whether an address has an account (no account
enumeration), but it echoes the address back and **reports a real send
failure**: Supabase answers an unknown address with plain success, so any
error from `resetPasswordForEmail` is a genuine failure (rate limit, mailer
refusal), not a hint. It used to be swallowed into the success message.
Tests: `tests/test-password-reset.cjs`.

⚠️ As of 2026-11-16 no reset email had ever been sent from this project
(`auth.users.recovery_sent_at` empty for everyone). Supabase's built-in mailer
is rate-limited and may only deliver to project team members — custom SMTP
(Authentication → Emails → SMTP settings) is what makes reset links reliable
for staff. Until then an admin resets a password from the Supabase dashboard
(Authentication → Users), or via SQL with
`extensions.crypt('<temp>', extensions.gen_salt('bf', 10))` on
`auth.users.encrypted_password`, and the employee changes it after sign-in.

### Missed cutoffs and Monday anchors (`findUninvoicedShifts`, `cycleAnchorWarning`)

An employee can only request their **most recent** finished cutoff, so a cutoff
nobody invoiced in time can never be requested again — and nothing used to say
so. Found 2026-11-02: Jona's Sep 21 – Oct 2 (~95 hrs) and Daryl's Sep 14 – 25 sat
uninvoiced for weeks. **Invoices → Shifts not on any invoice** (badge on the
Invoices nav) lists completed shifts in a cutoff *older* than the requestable
one, on a date no invoice of that person covers (any workflow state). It starts
at their first invoice, so time logged before invoicing moved into the app is
ignored. *Create invoice…* opens the builder on exactly those days; *Already
paid — hide* is remembered in **that browser only** (`localStorage`
`vc_uninvoiced_ok`) — a convenience, not a record.

The same incident had a second cause: Jona's bi-weekly anchor was a **Tuesday**
(Jul 28), so her cutoffs ran Tue–Mon, invoice #081 (Oct 6–19) swallowed the next
cutoff's Monday, and the app said her last cutoff was already invoiced. The
cycle form now warns, and asks before saving, a bi-weekly anchor that is not a
Monday. Monthly / twice-a-month anchors are a day of the month — no warning.
Tests: `tests/test-uninvoiced.cjs`.

`periodRange(period, customFrom)` — a `'custom'` period reads the date pair
named by `customFrom` (`'ts'` default, `'admin-ts'` for All timesheets). Both
pairs are in the page at once; before 2026-11-02 the admin side read the
employee's blank pair and every admin custom range (table and CSV) silently
became "this month so far".

### COA date window (`eligibleCoaDates`, `coaOldestCutoffStart`, `coaInvoiceFor`)

The COA date list covers the last 30 days **or** back to the start of the
cutoff *before* the one the employee can still invoice, whichever reaches
further. On 2026-11-04 Angela (monthly, anchored on the 3rd, so cutoffs run
3rd–2nd) could not file the Oct 2 COA HR had asked for: Oct 2 closed the
previous cutoff (Sep 3 – Oct 2, invoice #067, already acknowledged), and a flat
30-day window stopped at Oct 5. The last day of a cutoff is the one most often
still being fixed when its invoice goes in.

A day that is already on an invoice is still correctable, but **an approved COA
changes the timesheet, never an issued invoice**. The employee form says so
(`coaInvoiceFor`), and `approveCoa()` asks the admin to confirm, naming the
invoice. Revise the invoice separately if pay should change.
Tests: `tests/test-coa-window.cjs`.

### Cutoff release (`cycleReadyToInvoice`)

A cutoff is invoiceable when the WORK is done, not when the calendar says so:

- an open shift anywhere in the cycle always blocks it (hours aren’t final)
- `today > end` → ready
- `today === end` → ready once they’ve clocked out that day
- **still inside the cutoff** → ready when every remaining day is a weekend or
  paid holiday *and* the last working day is closed. A cutoff ending Sunday
  releases on the Friday for a day shift, and on the Saturday for a night shift
  whose Friday-dated entry closed at 5am.

When the requestable cutoff is already invoiced, the employee panel also says
when the NEXT one opens ("ends today — request it as soon as you clock out" on
its last day). Without that line, April on 2026-12-08 saw only "Nov 9 – 23
already has an invoice" on the last day of Nov 24 – Dec 8, and HR reported it as
"cannot generate invoice". Tests: `tests/test-request-next-cutoff.cjs`.

**A requestable cutoff starts after any invoice that covers its first days**
(`trimInvoicedStart`, inside `empRequestableCutoff()`). On 2026-12-08 April's
twice-a-month schedule moved from 9th–23rd / 24th–8th to the 5th/20th (anchor
Nov 21); her first new cutoff, Nov 21 – Dec 5, overlapped invoice #109
(Nov 9 – 23), so it is offered as **Nov 24 – Dec 5** with a note naming #109.
A cutoff an invoice covers completely reads as already invoiced. Only an
overlap at the START is trimmed. A fixed-salary stub still pre-fills the full
`cycleSalary()`; HR sets the real amount on approval.
Tests: `tests/test-cutoff-overlap.cjs`.

There is **no realtime subscription** anywhere in this app. Every admin panel is
a page-load snapshot; that is why the overview has a Refresh button.

### Never read a growing table without paging

PostgREST caps a single response at `db-max-rows` — **1000 on Supabase by
default** — and returns the cap **silently**: no error, no flag, just fewer rows
than exist. `hydrate()` fetched every time entry in one `.select()`, so the day
`time_entries` crossed 1000 the app began losing rows. Because Postgres returns
rows in roughly insertion order without an `ORDER BY`, the ones lost were the
**newest** — every old screen rendered perfectly while the most recent days
quietly disappeared. It surfaced as *"we can’t see last Friday and Monday"*,
which sounds like a filter bug and is not.

Every collection read goes through **`fetchAllRows(build, label)`**, which pages
in 1000-row chunks until a short page comes back. Two things matter:

- `build` must return a **fresh** query each call (a PostgREST builder is
  single-use).
- It appends `.order(id)` so paging is deterministic. Without a stable sort,
  pages can skip or repeat rows — worse than truncation, because it looks fine.

`demo.html`’s mock implements `range()` for the same reason: a mock that ignored
it would stop after one page and reproduce the very bug this prevents.

⚠️ Adding a new `.select()` over a whole table? Wrap it in `fetchAllRows`. The
failure mode is silent, gradual, and always hits the newest data first.

### Multi-select filters (`MULTI` / `initMultiFilter`)

Filters that pick *things* are checkbox panels, not single-choice `<select>`s:
the All-timesheets employee picker and the leave / COA history status filters.
**Period pickers stay single** — they select one date range, and “this week +
last month” is not a range.

**The ticked set IS the filter** — no special meaning for empty. Everything
ticked (the default) shows everything; ticking “All” selects every option;
unticking it clears them and the button reads **“None selected”** in a warning
style, with a matching empty state, so an empty table never reads as lost data.

New hires stay covered because `setMultiOptions()` notices when everything
*was* selected and re-selects everything. It also drops a selected value that no
longer exists — without that, terminating someone would filter a table to
nothing with no visible cause. State lives in `MULTI[id]`, not the DOM, since
the list is rebuilt whenever the roster changes.

⚠️ **Two bugs to never reintroduce, both invisible to jsdom:**

1. **Never interpolate an option value into an inline handler.** The first
   version built `onchange="onMultiToggle(id, JSON.stringify(value), …)"`, and
   `JSON.stringify` emits **double quotes**, which closed the double-quoted HTML
   attribute. Clicking a checkbox ticked the box and changed nothing — it only
   worked when called from script, which is exactly what the tests did. Values
   now ride in `data-multi-value` and a **single delegated `change` listener**
   handles every filter.
2. **Never rebuild the list on a toggle.** `renderMultiFilter()` builds the
   options (init / roster change only); `syncMultiFilter()` updates the button
   and the All box on every toggle. Rebuilding replaces the checkbox being
   clicked, which resets the panel scroll and drops focus — the list jumps under
   the cursor and the next click lands on the wrong person.

Both passed 33 jsdom assertions before being caught in a browser. The suite now
clicks real checkboxes (`tests/test-multi.cjs`, tests 34–43); do that for
anything interactive.

The button gets `.active` styling while filtering. A narrowed table that looks
identical to a full one is how “missing data” reports start.

Every list of people is sorted through **`byName`** — one comparator, so no two
screens disagree about the order. Case- and accent-insensitive, and numeric.
Applied to the timesheet filter, the holiday "Applies to" list, the Employees
table, payroll rows, current cutoffs and the payroll picker. Adding a new list
of names? Sort it with `byName` rather than leaving it in hydrate order.

To add one: markup `.multi` wrapper + `<id>-btn` + `<id>-panel`, then
`initMultiFilter(id, { allLabel, noun, options, onChange })`.

---

## Hard-won gotchas (these were real bugs — don't reintroduce)

1. **Admin review must load the SUBMITTED values, not a fresh recompute.**
   `reviewRequestedInvoice()` deliberately overwrites the freshly-seeded fields
   with what the employee actually submitted, and diffs them to show a
   "what changed" banner. A fresh recompute silently discards employee edits.

2. **`saveInvoice()` must persist `period_start` / `period_end` / `invoice_date`.**
   Omitting these silently reverted admin date corrections — invoices came out
   dated for periods before a contractor had even started.

3. **Never use `window.confirm()` for critical actions.** Browsers let users
   permanently suppress dialogs, after which `confirm()` returns `false` with no
   prompt — silently breaking clock in/out. Use the in-app `appConfirm()` modal.

4. **Don't discard line items with a blank label** — fall back to the type name.
   Silently dropping them ate people's allowances.

5. **Modals must cap at viewport height with a scrollable body.** Otherwise tall
   modals push their footer (and the Save button) off-screen. See `.modal`.

6. **Table action buttons: single line, panel scrolls.** `.actions-cell` is
   `nowrap`; `.panel` is `overflow-x: auto` with a visible scrollbar. Never
   `overflow: hidden` — it silently clips buttons.

7. **Terminated employees** are excluded from Timesheets/Payroll/pickers entirely
   and blocked at login *and* session restore. Historical data is preserved and
   reachable via Employees → Terminated.

8. **Preserve state across back-navigation.** `continueToRequestPreview()` keeps
   previously entered allowances/concern instead of resetting.

---

## Testing (do this — the app handles real payroll)

No test framework is wired up. The established workflow:

```bash
npm install jsdom          # logic/DOM assertions
pip install playwright && playwright install chromium   # real rendering
```

- **Parse check both files** after every change — extract the `<script>` and
  `eval` it with stubbed `window`/`document`.
- **jsdom** for logic: invoice math, workflow transitions, persistence.
- **`tests/`** holds the committed suites — run them after any change to
  invoice math, hydration or the filters. Earlier suites lived in a temp
  scratchpad and were lost between sessions; anything worth asserting goes in
  the repo.
- **Playwright** for anything visual — layout, overflow, button visibility.
  jsdom does not do real layout and will report a clipped button as "visible".
- **Verify div balance** in `demo.html` after markup surgery — an unclosed div
  once nested the entire app inside a `display:none` container and blanked the page.

Always test the **full round trip** for invoice changes:
employee requests → admin reviews → approves → employee sees result.

---

## Working style the owner expects
- Fix root causes, not symptoms.
- Say clearly what was **not** done or **not** tested.
- Flag assumptions rather than silently guessing.
- Reproduce a reported bug before fixing it, then verify the fix against that repro.
- Communication is a mix of English and Filipino/Tagalog.

### Emergency Leave is deliberately uncredited

`LEAVE_BALANCE_FIELDS` lists only `Vacation` and `Sick`. Emergency Leave is
filed and approved like any other leave but **deducts nothing** —
`drawDownLeaveBalance()` no-ops on any type missing from that map, which is what
makes the omission sufficient rather than needing a special case.

This reversed an earlier decision (EL used to carry a 5-day balance); migration
016 dropped `el_balance` / `el_allocation`. **Don't re-add EL to that map**
without the owner asking for it. Historical `Emergency` rows in
`leave_balance_adjustments` are kept on purpose and stay readable.
