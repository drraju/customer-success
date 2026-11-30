# Customer Success

A daily workspace for a customer success team. It keeps the book of business, renewals, success plans, meetings, wins, and tasks in one place. The app runs as one Docker container and stores its data in SQLite.

## Run

From this directory:

```bash
docker compose up
```

Open [http://localhost:3000](http://localhost:3000).

The first visit asks you to create the owner account. That account can add teammates. The database is created on the `cs-data` volume at `/data/cs.db`. Mailbox passwords are encrypted with a key file stored next to the database. Neither file is in git.

To rebuild after a code change:

```bash
docker compose up --build
```

Stopping the container does not delete the volume. Accounts, meetings, and the owner login stay where they are. The container restarts unless you stop it, and Docker checks `http://localhost:3000/api/health`.

## Production

Put the container behind HTTPS and set `COOKIE_SECURE=1` so the session cookie is only sent on HTTPS. Leave that unset for local HTTP.

```yaml
environment:
  DATABASE_PATH: /data/cs.db
  COOKIE_SECURE: "1"
  SEED_SAMPLE: "0"
```

`SEED_SAMPLE=0` starts an empty book. The default includes Northwind, Acme, and Globex when the database has no accounts.

Only the owner can delete an account. Teammates can still edit the book. Sign-in locks an email for 15 minutes after 8 failures. Changing a password signs out that person's other sessions.

Copy the database while the container is running:

```bash
docker run --rm -v customer-success_cs-data:/data -v "$PWD":/backup alpine cp /data/cs.db /backup/cs-backup.db
```

Keep that file, and `secret` from the same volume, together. The secret decrypts saved mailbox passwords.

A fresh database includes three sample accounts: Northwind, Acme, and Globex. They can be deleted in the app.

## Screens

The signed-in app uses one left-hand navigation. Home can show **Mine** or **Team**. Mine is the signed-in person's accounts and assigned tasks. Team is the whole book.

**Home.** The morning view. Counts for at-risk accounts, renewals due in 90 days, open tasks, and meetings this week. Charts for accounts by health and ARR by health. Lists for touches due this week, accounts that need a conversation, save plans, alerts, upcoming renewals, at-risk accounts, upcoming meetings, open tasks, and recent wins.

**Alerts.** One alert for each health factor that is not Healthy. Dismiss an alert you have handled. It opens again if that problem clears and returns, or if it gets worse.

**Customers.** Search and filters for health, stage, renewal window, and owner. **New account** creates the account, six success-plan phases, and an open renewal.

**Customer record.** Header with the calculated health and the five reasons. Tabs:

- Overview shows the account brief (goal, blocker, renewal story, next step), the account details, including the next touch date, and a timeline of notes, meetings, emails, wins, and completed tasks.
- Contacts lists the people on the account. One person is primary. Calendar and mail match any of their addresses. The champion and the executive sponsor show their last meeting or email, and can be marked as having left.
- Success plan is the phase list: Kickoff, Onboarding, Adoption, Value, Expansion, and Renewal. Each phase is Not started, In progress, Blocked, or Done, with an optional target date.
- Meetings, Wins, Renewal, and Tasks are edited on the account and also appear on their own pages.

**Renewals.** Forecast, a stage board, and an upcoming list. Forecast groups open deals into this quarter and the next, with Commit, Best case, Pipeline, and Omitted totals, the close plan on each deal, and a Slipped list for a date that moved out, a forecast that dropped, or a deal with no update in 7 days. Stages are Not started, In progress, Negotiation, Committed, Closed won, and Closed lost. Risk is Low, Medium, or High. Inside 90 days the renewal has a fixed checklist. Marking a step done adds a task due in 7 days. Closed won keeps that deal and opens the next term one year later. Closed lost marks the account Churned and removes it from the Home book.

**Tasks.** A board of Not started, In progress, and Done. Each card has an account, due date, priority, and assignee.

**Wins.** A dated list. A win has a type (Adoption, Expansion, Executive sponsor, Reference, ROI proof, or Other), an impact, an ARR impact, and a summary.

**Sync.** Each person can save a calendar address (an `http` or `https` `.ics` feed) and an IMAP mailbox. Events and messages are matched to contact email addresses. A calendar event that matches nobody can be assigned to an account or dismissed.

**Team.** The owner adds teammates and can remove them. Anyone can change their own password. Only the owner can delete an account.

## How a customer success manager uses it

1. Open Home. **Touches** is who you owe a conversation today or this week. **Needs a touch** adds accounts that are at risk or renewing inside 30 days and have gone quiet, plus any champion or executive sponsor with no meeting or email in 21 days.
2. Open the account brief before the call. It holds the goal for this term, what is blocking value, the renewal story, and the single next step.
3. Log the meeting, choose who it was with, and set the next touch date. Write the next steps and leave **Add the next steps as a task** checked. The task is due in seven days and assigned to you.
4. On the renewal, keep the close plan current: blocker, decision maker, next commercial step, and its date. Inside 90, 60, and 30 days, mark the checklist. Each completed step becomes a task.
5. On Renewals, open **Forecast**. Read this quarter and the next, then **Slipped** for a date that moved out, a forecast that dropped, or a deal with no update. Closed won opens the next term. Closed lost marks the account Churned.
6. A meeting or note that names the champion or sponsor counts as their last touch. An account with a future next-touch date and a meeting that was not concerned leaves **Needs a touch**. A concerned meeting, a champion who left, or a silent sponsor stays on the list.
7. When an account is at risk, write a **save plan**: one action, an owner, and a date. Home lists plans due this week and at-risk accounts that still have none. Mark it Saved or Lost when the intervention ends.

## Health

Health is calculated when you open the app. The labels are Healthy, Needs attention, and At risk. The worst factor sets the label:

| Factor | Needs attention | At risk |
| --- | --- | --- |
| Renewal date | Inside 30 days | Overdue |
| Open renewal risk | Medium | High |
| Success plan | A phase is past its target | A phase is blocked |
| Last meeting | The last past meeting was concerned | — |
| Tasks | An open task is overdue | — |

No renewal date, a low-risk renewal, and a future meeting leave those factors Healthy.

## Local development

```bash
npm ci
npx next build
DATABASE_PATH=./data/cs.db npx next start -H 127.0.0.1 -p 3000
```

The supported run is `docker compose up`. The image listens on port 3000.

## Outside this app

This app does not include a rules engine, surveys, product-usage analytics, people maps, journey automation, AI, or CRM sync. Health is not a configurable score.
