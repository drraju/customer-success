"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  claimUnassigned,
  clearLoginFailures,
  clearSession,
  countUsers,
  dropOtherSessions,
  findUserByEmail,
  getCurrentUser,
  hashPassword,
  isEmail,
  loginBlocked,
  recordLoginFailure,
  listUsers,
  normalizeEmail,
  startSession,
  userExists,
  verifyPassword,
} from "@/lib/auth";
import { getDb } from "@/lib/db";
import { addYears, isoDaysFromToday, todayIso } from "@/lib/dates";
import { recordChange } from "@/lib/audit";
import { encryptSecret } from "@/lib/secret";
import { syncCalendar, syncMailbox } from "@/lib/sync";
import {
  FORECASTS,
  IMPACTS,
  MEETING_TYPES,
  MILESTONE_STATUSES,
  PHASES,
  CONTACT_ROLES,
  PRIORITIES,
  RENEWAL_STAGES,
  RISKS,
  SENTIMENTS,
  STAGES,
  TASK_STATUSES,
  WIN_TYPES,
  SAVE_STATUSES,
  isClosedRenewal,
  isOneOf,
} from "@/lib/constants";

function field(formData: FormData, key: string) {
  return String(formData.get(key) ?? "").trim();
}

function amount(formData: FormData, key: string) {
  const value = Number(formData.get(key));
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

function dateOrNull(formData: FormData, key: string) {
  const value = field(formData, key);
  return value || null;
}

function refresh() {
  revalidatePath("/", "layout");
}

async function actor() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return user;
}

function chosenUser(value: string, fallback: string) {
  return userExists(value) ? value : fallback;
}

function savePrimaryContact(customerId: string, name: string, email: string) {
  const db = getDb();
  const normalized = email.trim().toLowerCase();
  const primary = db.prepare("SELECT id FROM contacts WHERE customer_id = ? AND is_primary = 1").get(customerId) as { id: string } | undefined;
  if (!name && !normalized) {
    if (primary) db.prepare("DELETE FROM contacts WHERE id = ?").run(primary.id);
    return;
  }
  const label = name || normalized;
  if (primary) {
    db.prepare("UPDATE contacts SET name = ?, email = ? WHERE id = ?").run(label, normalized, primary.id);
    return;
  }
  db.prepare("INSERT INTO contacts (id, customer_id, name, email, role, is_primary) VALUES (?, ?, ?, ?, 'Champion', 1)").run(
    crypto.randomUUID(),
    customerId,
    label,
    normalized,
  );
}

export async function createOwner(formData: FormData) {
  if (countUsers() > 0) redirect("/login");
  const name = field(formData, "name");
  const email = normalizeEmail(field(formData, "email"));
  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirm") ?? "");
  if (!name || !isEmail(email) || password.length < 8 || password !== confirm) {
    redirect("/setup?error=1");
  }
  const id = crypto.randomUUID();
  getDb()
    .prepare("INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, 'owner', ?)")
    .run(id, name, email, hashPassword(password), new Date().toISOString());
  claimUnassigned(id);
  await startSession(id);
  refresh();
  redirect("/");
}

export async function signIn(formData: FormData) {
  const email = normalizeEmail(field(formData, "email"));
  const password = String(formData.get("password") ?? "");
  if (loginBlocked(email)) redirect("/login?error=1");
  const user = findUserByEmail(email);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    recordLoginFailure(email);
    redirect("/login?error=1");
  }
  clearLoginFailures(email);
  await startSession(user.id);
  redirect("/");
}

export async function signOut() {
  await clearSession();
  redirect("/login");
}

export async function addMember(formData: FormData) {
  const current = await actor();
  if (current.role !== "owner") redirect("/team");
  const name = field(formData, "name");
  const email = normalizeEmail(field(formData, "email"));
  const password = String(formData.get("password") ?? "");
  if (!name || !isEmail(email) || password.length < 8) redirect("/team?error=invalid");
  if (findUserByEmail(email)) redirect("/team?error=email");
  getDb()
    .prepare("INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, 'member', ?)")
    .run(crypto.randomUUID(), name, email, hashPassword(password), new Date().toISOString());
  refresh();
  redirect("/team?added=1");
}

export async function removeMember(formData: FormData) {
  const current = await actor();
  const id = field(formData, "id");
  if (current.role !== "owner" || !id || id === current.id) return;
  const target = listUsers().find((user) => user.id === id);
  if (!target) return;
  const owners = listUsers().filter((user) => user.role === "owner").length;
  if (target.role === "owner" && owners <= 1) return;
  const db = getDb();
  db.prepare("UPDATE customers SET owner_id = ? WHERE owner_id = ?").run(current.id, id);
  db.prepare("UPDATE tasks SET assignee_id = ? WHERE assignee_id = ?").run(current.id, id);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
  db.prepare("DELETE FROM calendar_feeds WHERE user_id = ?").run(id);
  db.prepare("DELETE FROM mailboxes WHERE user_id = ?").run(id);
  db.prepare("DELETE FROM unmatched_events WHERE user_id = ?").run(id);
  db.prepare("DELETE FROM users WHERE id = ?").run(id);
  refresh();
}

export async function changePassword(formData: FormData) {
  const current = await actor();
  const existing = findUserByEmail(current.email);
  const password = String(formData.get("password") ?? "");
  const next = String(formData.get("next") ?? "");
  const confirm = String(formData.get("confirm") ?? "");
  if (!existing || !verifyPassword(password, existing.passwordHash) || next.length < 8 || next !== confirm) {
    redirect("/team?error=password");
  }
  getDb().prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(next), current.id);
  await dropOtherSessions(current.id);
  refresh();
  redirect("/team?password=1");
}

function insertStandardPlan(customerId: string) {
  const db = getDb();
  const insert = db.prepare(
    `INSERT INTO milestones (id, customer_id, name, phase, status, target_date, sort_order)
     VALUES (?, ?, ?, ?, 'Not started', NULL, ?)`,
  );
  PHASES.forEach((phase, index) => {
    insert.run(crypto.randomUUID(), customerId, phase, phase, index);
  });
}

export async function createCustomer(formData: FormData) {
  const name = field(formData, "name");
  const stage = field(formData, "stage");
  const arr = amount(formData, "arr");
  const renewalDate = dateOrNull(formData, "renewalDate");
  const primaryContact = field(formData, "primaryContact");
  if (!name || !isOneOf(stage, STAGES)) {
    redirect("/customers/new?error=missing");
  }
  const current = await actor();
  const ownerId = chosenUser(field(formData, "ownerId"), current.id);

  const id = crypto.randomUUID();
  const db = getDb();
  db.exec("BEGIN");
  try {
    db.prepare(
      `INSERT INTO customers (id, name, health, stage, arr, renewal_date, primary_contact, contact_email, created_at, owner_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
    ).run(id, name, "Healthy", stage, arr, renewalDate, primaryContact, new Date().toISOString(), ownerId);
    if (primaryContact) savePrimaryContact(id, primaryContact, "");
    db.prepare(
      `INSERT INTO renewals (id, customer_id, name, amount, stage, risk, forecast, renewal_date, notes)
       VALUES (?, ?, ?, ?, 'Not started', 'Low', 'Pipeline', ?, '')`,
    ).run(crypto.randomUUID(), id, `${name} renewal`, arr, renewalDate);
    insertStandardPlan(id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  refresh();
  redirect(`/customers/${id}?tab=plan`);
}

export async function updateCustomer(formData: FormData) {
  const id = field(formData, "id");
  const stage = field(formData, "stage");
  const arr = amount(formData, "arr");
  const renewalDate = dateOrNull(formData, "renewalDate");
  const primaryContact = field(formData, "primaryContact");
  const contactEmail = field(formData, "contactEmail");
  const nextTouch = dateOrNull(formData, "nextTouch");
  if (!id || !isOneOf(stage, STAGES)) return;
  const current = await actor();
  const ownerId = chosenUser(field(formData, "ownerId"), current.id);
  const db = getDb();
  const previous = db.prepare("SELECT renewal_date FROM customers WHERE id = ?").get(id) as { renewal_date: string | null } | undefined;
  db.prepare(
    `UPDATE customers
     SET stage = ?, arr = ?, renewal_date = ?, primary_contact = ?, contact_email = ?, owner_id = ?, next_touch_date = ?
     WHERE id = ?`,
  ).run(stage, arr, renewalDate, primaryContact, contactEmail, ownerId, nextTouch, id);
  savePrimaryContact(id, primaryContact, contactEmail);
  db.prepare(
    `UPDATE renewals SET renewal_date = ?
     WHERE customer_id = ? AND stage NOT IN ('Closed won', 'Closed lost')`,
  ).run(renewalDate, id);
  recordChange(id, current.id, "Updated the account", `${stage} · renewal ${renewalDate ?? "no date"}`);
  if (previous?.renewal_date && renewalDate && renewalDate > previous.renewal_date) {
    recordChange(id, current.id, "Moved the renewal date", `${previous.renewal_date} → ${renewalDate}`);
  }
  refresh();
}

export async function deleteCustomer(formData: FormData) {
  const current = await actor();
  if (current.role !== "owner") return;
  const id = field(formData, "id");
  if (!id) return;
  getDb().prepare("DELETE FROM customers WHERE id = ?").run(id);
  refresh();
  redirect("/customers");
}

export async function addStandardPlan(formData: FormData) {
  await actor();
  const customerId = field(formData, "customerId");
  if (!customerId) return;
  const db = getDb();
  const existing = db.prepare("SELECT COUNT(*) AS n FROM milestones WHERE customer_id = ?").get(customerId) as { n: number };
  if (existing.n > 0) return;
  insertStandardPlan(customerId);
  refresh();
}

export async function updateMilestone(formData: FormData) {
  await actor();
  const id = field(formData, "id");
  const status = field(formData, "status");
  const targetDate = dateOrNull(formData, "targetDate");
  if (!id || !isOneOf(status, MILESTONE_STATUSES)) return;
  getDb().prepare("UPDATE milestones SET status = ?, target_date = ? WHERE id = ?").run(status, targetDate, id);
  refresh();
}

export async function createMeeting(formData: FormData) {
  const current = await actor();
  const customerId = field(formData, "customerId");
  const title = field(formData, "title");
  const meetingDate = field(formData, "meetingDate");
  const type = field(formData, "type");
  const sentiment = field(formData, "sentiment");
  const outcome = field(formData, "outcome");
  const nextSteps = field(formData, "nextSteps");
  const nextTouch = dateOrNull(formData, "nextTouch");
  if (!customerId || !title || !meetingDate || !isOneOf(type, MEETING_TYPES) || !isOneOf(sentiment, SENTIMENTS)) return;
  const db = getDb();
  const contactId = field(formData, "contactId");
  const contact = contactId
    ? (db.prepare("SELECT id FROM contacts WHERE id = ? AND customer_id = ?").get(contactId, customerId) as { id: string } | undefined)
    : undefined;
  db.prepare(
    `INSERT INTO meetings (id, customer_id, title, meeting_date, type, sentiment, outcome, next_steps, contact_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(crypto.randomUUID(), customerId, title, meetingDate, type, sentiment, outcome, nextSteps, contact?.id ?? null);
  if (nextTouch) db.prepare("UPDATE customers SET next_touch_date = ? WHERE id = ?").run(nextTouch, customerId);
  if (formData.get("makeTask") === "on" && nextSteps) {
    db.prepare(
      `INSERT INTO tasks (id, customer_id, title, status, due_date, priority, completed_at, assignee_id)
       VALUES (?, ?, ?, 'Not started', ?, 'Medium', NULL, ?)`,
    ).run(crypto.randomUUID(), customerId, nextSteps.slice(0, 140), isoDaysFromToday(7), current.id);
  }
  recordChange(customerId, current.id, "Logged a meeting", `${title} · ${sentiment}`);
  refresh();
}

export async function deleteMeeting(formData: FormData) {
  await actor();
  const id = field(formData, "id");
  if (!id) return;
  getDb().prepare("DELETE FROM meetings WHERE id = ?").run(id);
  refresh();
}

export async function createWin(formData: FormData) {
  const current = await actor();
  const customerId = field(formData, "customerId");
  const name = field(formData, "name");
  const type = field(formData, "type");
  const impact = field(formData, "impact");
  const arrImpact = amount(formData, "arrImpact");
  const winDate = field(formData, "winDate");
  const summary = field(formData, "summary");
  if (!customerId || !name || !winDate || !isOneOf(type, WIN_TYPES) || !isOneOf(impact, IMPACTS)) return;
  getDb()
    .prepare(
      `INSERT INTO wins (id, customer_id, name, type, impact, arr_impact, win_date, summary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(crypto.randomUUID(), customerId, name, type, impact, arrImpact, winDate, summary);
  recordChange(customerId, current.id, "Logged a win", name);
  refresh();
}

export async function deleteWin(formData: FormData) {
  await actor();
  const id = field(formData, "id");
  if (!id) return;
  getDb().prepare("DELETE FROM wins WHERE id = ?").run(id);
  refresh();
}

export async function createTask(formData: FormData) {
  const customerId = field(formData, "customerId");
  const title = field(formData, "title");
  const dueDate = dateOrNull(formData, "dueDate");
  const priority = field(formData, "priority");
  if (!customerId || !title || !isOneOf(priority, PRIORITIES)) return;
  const current = await actor();
  const assigneeId = chosenUser(field(formData, "assigneeId"), current.id);
  getDb()
    .prepare(
      `INSERT INTO tasks (id, customer_id, title, status, due_date, priority, completed_at, assignee_id)
       VALUES (?, ?, ?, 'Not started', ?, ?, NULL, ?)`,
    )
    .run(crypto.randomUUID(), customerId, title, dueDate, priority, assigneeId);
  refresh();
}

export async function updateTaskAssignee(formData: FormData) {
  const id = field(formData, "id");
  const assigneeId = field(formData, "assigneeId");
  if (!id || !userExists(assigneeId)) return;
  await actor();
  getDb().prepare("UPDATE tasks SET assignee_id = ? WHERE id = ?").run(assigneeId, id);
  refresh();
}

export async function updateTaskStatus(formData: FormData) {
  const current = await actor();
  const id = field(formData, "id");
  const status = field(formData, "status");
  if (!id || !isOneOf(status, TASK_STATUSES)) return;
  if (status === "Done") {
    getDb()
      .prepare("UPDATE tasks SET status = ?, completed_at = COALESCE(completed_at, ?) WHERE id = ?")
      .run(status, todayIso(), id);
    const task = getDb().prepare("SELECT customer_id, title FROM tasks WHERE id = ?").get(id) as
      | { customer_id: string; title: string }
      | undefined;
    if (task) recordChange(task.customer_id, current.id, "Completed a task", task.title);
    getDb().prepare("UPDATE renewal_checks SET done = 1 WHERE task_id = ?").run(id);
  } else {
    getDb().prepare("UPDATE tasks SET status = ?, completed_at = NULL WHERE id = ?").run(status, id);
  }
  refresh();
}

export async function deleteTask(formData: FormData) {
  await actor();
  const id = field(formData, "id");
  if (!id) return;
  getDb().prepare("DELETE FROM tasks WHERE id = ?").run(id);
  refresh();
}

function applyRenewalOutcome(renewalId: string, previousStage: string, nextStage: string) {
  if (isClosedRenewal(previousStage) || !isClosedRenewal(nextStage)) return;
  const db = getDb();
  const renewal = db
    .prepare(
      `SELECT r.customer_id, r.amount, r.renewal_date, c.name AS customer_name, c.arr, c.stage
       FROM renewals r JOIN customers c ON c.id = r.customer_id
       WHERE r.id = ?`,
    )
    .get(renewalId) as
    | { customer_id: string; amount: number; renewal_date: string | null; customer_name: string; arr: number; stage: string }
    | undefined;
  if (!renewal) return;

  if (nextStage === "Closed lost") {
    db.prepare("UPDATE customers SET stage = 'Churned', renewal_date = NULL WHERE id = ?").run(renewal.customer_id);
    return;
  }

  const nextDate = addYears(renewal.renewal_date || todayIso(), 1);
  const amount = renewal.amount > 0 ? renewal.amount : renewal.arr;
  const open = db
    .prepare("SELECT COUNT(*) AS n FROM renewals WHERE customer_id = ? AND stage NOT IN ('Closed won', 'Closed lost')")
    .get(renewal.customer_id) as { n: number };
  if (open.n === 0) {
    db.prepare(
      `INSERT INTO renewals (id, customer_id, name, amount, stage, risk, forecast, renewal_date, notes)
       VALUES (?, ?, ?, ?, 'Not started', 'Low', 'Pipeline', ?, '')`,
    ).run(crypto.randomUUID(), renewal.customer_id, `${renewal.customer_name} renewal`, amount, nextDate);
  }
  if (renewal.stage === "Churned") {
    db.prepare("UPDATE customers SET renewal_date = ?, arr = ?, stage = 'Value' WHERE id = ?").run(nextDate, amount, renewal.customer_id);
    return;
  }
  db.prepare("UPDATE customers SET renewal_date = ?, arr = ? WHERE id = ?").run(nextDate, amount, renewal.customer_id);
}

export async function updateRenewal(formData: FormData) {
  const current = await actor();
  const id = field(formData, "id");
  const stage = field(formData, "stage");
  const risk = field(formData, "risk");
  const forecast = field(formData, "forecast");
  const value = amount(formData, "amount");
  const renewalDate = dateOrNull(formData, "renewalDate");
  const notes = field(formData, "notes");
  const closeBlocker = field(formData, "closeBlocker");
  const decisionMaker = field(formData, "decisionMaker");
  const commercialStep = field(formData, "commercialStep");
  const commercialStepDate = dateOrNull(formData, "commercialStepDate");
  if (!id || !isOneOf(stage, RENEWAL_STAGES) || !isOneOf(risk, RISKS) || !isOneOf(forecast, FORECASTS)) return;
  const db = getDb();
  const existing = db
    .prepare(
      `SELECT customer_id, name, stage, forecast, renewal_date, close_blocker, decision_maker, commercial_step, commercial_step_date
       FROM renewals WHERE id = ?`,
    )
    .get(id) as
    | {
        customer_id: string;
        name: string;
        stage: string;
        forecast: string;
        renewal_date: string | null;
        close_blocker: string;
        decision_maker: string;
        commercial_step: string;
        commercial_step_date: string | null;
      }
    | undefined;
  if (!existing) return;
  db.prepare(
    `UPDATE renewals
     SET amount = ?, stage = ?, risk = ?, forecast = ?, renewal_date = ?, notes = ?,
         close_blocker = ?, decision_maker = ?, commercial_step = ?, commercial_step_date = ?
     WHERE id = ?`,
  ).run(value, stage, risk, forecast, renewalDate, notes, closeBlocker, decisionMaker, commercialStep, commercialStepDate, id);
  if (existing.stage !== stage) recordChange(existing.customer_id, current.id, "Moved the renewal", `${existing.name} → ${stage}`);
  if (existing.forecast !== forecast) recordChange(existing.customer_id, current.id, "Updated the forecast", `${existing.forecast} → ${forecast}`);
  if (existing.renewal_date && renewalDate && renewalDate > existing.renewal_date) {
    recordChange(existing.customer_id, current.id, "Moved the renewal date", `${existing.renewal_date} → ${renewalDate}`);
  }
  const closeChanged =
    existing.close_blocker !== closeBlocker ||
    existing.decision_maker !== decisionMaker ||
    existing.commercial_step !== commercialStep ||
    existing.commercial_step_date !== commercialStepDate;
  if (closeChanged) recordChange(existing.customer_id, current.id, "Updated the close plan", commercialStep || closeBlocker || decisionMaker);
  if (!isClosedRenewal(stage)) {
    db.prepare("UPDATE customers SET renewal_date = ? WHERE id = ?").run(renewalDate, existing.customer_id);
  } else {
    applyRenewalOutcome(id, existing.stage, stage);
  }
  refresh();
}

export async function updateRenewalStage(formData: FormData) {
  const current = await actor();
  const id = field(formData, "id");
  const stage = field(formData, "stage");
  if (!id || !isOneOf(stage, RENEWAL_STAGES)) return;
  const db = getDb();
  const existing = db.prepare("SELECT stage FROM renewals WHERE id = ?").get(id) as { stage: string } | undefined;
  if (!existing) return;
  db.prepare("UPDATE renewals SET stage = ? WHERE id = ?").run(stage, id);
  const renewal = db.prepare("SELECT customer_id, name FROM renewals WHERE id = ?").get(id) as
    | { customer_id: string; name: string }
    | undefined;
  if (renewal) recordChange(renewal.customer_id, current.id, "Moved the renewal", `${renewal.name} → ${stage}`);
  applyRenewalOutcome(id, existing.stage, stage);
  refresh();
}

export async function createRenewal(formData: FormData) {
  await actor();
  const customerId = field(formData, "customerId");
  const value = amount(formData, "amount");
  const renewalDate = dateOrNull(formData, "renewalDate");
  if (!customerId) return;
  const db = getDb();
  const customer = db.prepare("SELECT name FROM customers WHERE id = ?").get(customerId) as { name: string } | undefined;
  if (!customer) return;
  const open = db
    .prepare("SELECT COUNT(*) AS n FROM renewals WHERE customer_id = ? AND stage NOT IN ('Closed won', 'Closed lost')")
    .get(customerId) as { n: number };
  if (open.n > 0) return;
  db.prepare(
    `INSERT INTO renewals (id, customer_id, name, amount, stage, risk, forecast, renewal_date, notes)
     VALUES (?, ?, ?, ?, 'Not started', 'Low', 'Pipeline', ?, '')`,
  ).run(crypto.randomUUID(), customerId, `${customer.name} renewal`, value, renewalDate);
  db.prepare("UPDATE customers SET renewal_date = ? WHERE id = ?").run(renewalDate, customerId);
  refresh();
}

export async function deleteRenewal(formData: FormData) {
  await actor();
  const id = field(formData, "id");
  if (!id) return;
  getDb().prepare("DELETE FROM renewals WHERE id = ?").run(id);
  refresh();
  redirect("/renewals");
}

function feedUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.toString();
}

export async function saveCalendarFeed(formData: FormData) {
  const user = await actor();
  const url = feedUrl(field(formData, "url"));
  if (!url) redirect("/sync?error=calendar");
  getDb()
    .prepare(
      `INSERT INTO calendar_feeds (user_id, url, last_synced_at, last_status)
       VALUES (?, ?, NULL, '')
       ON CONFLICT(user_id) DO UPDATE SET url = excluded.url`,
    )
    .run(user.id, url);
  refresh();
  redirect("/sync?saved=calendar");
}

export async function runCalendarSync() {
  const user = await actor();
  await syncCalendar(user.id);
  refresh();
  redirect("/sync");
}

export async function assignEvent(formData: FormData) {
  const user = await actor();
  const id = field(formData, "id");
  const customerId = field(formData, "customerId");
  if (!id || !customerId) return;
  const db = getDb();
  const event = db
    .prepare("SELECT external_uid, title, meeting_date, details FROM unmatched_events WHERE id = ? AND user_id = ?")
    .get(id, user.id) as { external_uid: string; title: string; meeting_date: string; details: string } | undefined;
  const customer = db.prepare("SELECT id FROM customers WHERE id = ?").get(customerId) as { id: string } | undefined;
  if (!event || !customer) return;
  const existing = db.prepare("SELECT id FROM meetings WHERE external_uid = ?").get(event.external_uid) as { id: string } | undefined;
  if (!existing) {
    db.prepare(
      `INSERT INTO meetings (id, customer_id, title, meeting_date, type, sentiment, outcome, next_steps, external_uid, source)
       VALUES (?, ?, ?, ?, 'Other', 'Neutral', ?, '', ?, 'calendar')`,
    ).run(crypto.randomUUID(), customerId, event.title, event.meeting_date, event.details, event.external_uid);
  }
  db.prepare("DELETE FROM unmatched_events WHERE id = ?").run(id);
  refresh();
}

export async function dismissEvent(formData: FormData) {
  const user = await actor();
  const id = field(formData, "id");
  if (!id) return;
  getDb().prepare("DELETE FROM unmatched_events WHERE id = ? AND user_id = ?").run(id, user.id);
  refresh();
}

export async function saveMailbox(formData: FormData) {
  const user = await actor();
  const host = field(formData, "host");
  const username = field(formData, "username");
  const port = Number(formData.get("port"));
  const password = String(formData.get("password") ?? "");
  const secure = formData.get("secure") === "1" ? 1 : 0;
  if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535) redirect("/sync?error=mail");
  const db = getDb();
  const existing = db.prepare("SELECT password_enc FROM mailboxes WHERE user_id = ?").get(user.id) as { password_enc: string } | undefined;
  const passwordEnc = password ? encryptSecret(password) : existing?.password_enc;
  if (!passwordEnc) redirect("/sync?error=mail");
  db.prepare(
    `INSERT INTO mailboxes (user_id, host, port, username, password_enc, secure, last_synced_at, last_status)
     VALUES (?, ?, ?, ?, ?, ?, NULL, '')
     ON CONFLICT(user_id) DO UPDATE SET host = excluded.host, port = excluded.port, username = excluded.username,
       password_enc = excluded.password_enc, secure = excluded.secure`,
  ).run(user.id, host, port, username, passwordEnc, secure);
  refresh();
  redirect("/sync?saved=mail");
}

export async function runMailSync() {
  const user = await actor();
  await syncMailbox(user.id);
  refresh();
  redirect("/sync");
}

export async function createContact(formData: FormData) {
  await actor();
  const customerId = field(formData, "customerId");
  const name = field(formData, "name");
  const email = field(formData, "email").toLowerCase();
  const role = field(formData, "role");
  if (!customerId || !name || !isOneOf(role, CONTACT_ROLES)) return;
  if (email && !isEmail(email)) return;
  const db = getDb();
  const customer = db.prepare("SELECT id FROM customers WHERE id = ?").get(customerId);
  if (!customer) return;
  if (email) {
    const taken = db.prepare("SELECT id FROM contacts WHERE customer_id = ? AND lower(email) = ?").get(customerId, email);
    if (taken) return;
  }
  const count = db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE customer_id = ?").get(customerId) as { n: number };
  const primary = count.n === 0;
  db.prepare("INSERT INTO contacts (id, customer_id, name, email, role, is_primary) VALUES (?, ?, ?, ?, ?, ?)").run(
    crypto.randomUUID(),
    customerId,
    name,
    email,
    role,
    primary ? 1 : 0,
  );
  if (primary) db.prepare("UPDATE customers SET primary_contact = ?, contact_email = ? WHERE id = ?").run(name, email, customerId);
  refresh();
}

export async function makePrimaryContact(formData: FormData) {
  await actor();
  const id = field(formData, "id");
  const db = getDb();
  const row = db.prepare("SELECT customer_id, name, email FROM contacts WHERE id = ?").get(id) as
    | { customer_id: string; name: string; email: string }
    | undefined;
  if (!row) return;
  db.prepare("UPDATE contacts SET is_primary = 0 WHERE customer_id = ?").run(row.customer_id);
  db.prepare("UPDATE contacts SET is_primary = 1 WHERE id = ?").run(id);
  db.prepare("UPDATE customers SET primary_contact = ?, contact_email = ? WHERE id = ?").run(row.name, row.email, row.customer_id);
  refresh();
}

export async function deleteContact(formData: FormData) {
  await actor();
  const id = field(formData, "id");
  const db = getDb();
  const row = db.prepare("SELECT customer_id, is_primary FROM contacts WHERE id = ?").get(id) as
    | { customer_id: string; is_primary: number }
    | undefined;
  if (!row) return;
  db.prepare("DELETE FROM contacts WHERE id = ?").run(id);
  if (row.is_primary === 1) {
    const next = db
      .prepare("SELECT id FROM contacts WHERE customer_id = ? ORDER BY name COLLATE NOCASE LIMIT 1")
      .get(row.customer_id) as { id: string } | undefined;
    if (next) db.prepare("UPDATE contacts SET is_primary = 1 WHERE id = ?").run(next.id);
  }
  const primary = db.prepare("SELECT name, email FROM contacts WHERE customer_id = ? AND is_primary = 1").get(row.customer_id) as
    | { name: string; email: string }
    | undefined;
  db.prepare("UPDATE customers SET primary_contact = ?, contact_email = ? WHERE id = ?").run(
    primary?.name ?? "",
    primary?.email ?? "",
    row.customer_id,
  );
  refresh();
}

export async function updateBrief(formData: FormData) {
  const current = await actor();
  const id = field(formData, "id");
  const goal = field(formData, "goal");
  const valueBlocker = field(formData, "valueBlocker");
  const renewalStory = field(formData, "renewalStory");
  const nextStep = field(formData, "nextStep");
  if (!id) return;
  const customer = getDb().prepare("SELECT id FROM customers WHERE id = ?").get(id);
  if (!customer) return;
  getDb()
    .prepare("UPDATE customers SET goal = ?, value_blocker = ?, renewal_story = ?, next_step = ? WHERE id = ?")
    .run(goal, valueBlocker, renewalStory, nextStep, id);
  recordChange(id, current.id, "Updated the brief", nextStep || goal || "Account brief");
  refresh();
}

export async function markContactLeft(formData: FormData) {
  const current = await actor();
  const id = field(formData, "id");
  const db = getDb();
  const row = db.prepare("SELECT customer_id, name, left_on FROM contacts WHERE id = ?").get(id) as
    | { customer_id: string; name: string; left_on: string | null }
    | undefined;
  if (!row) return;
  const leftOn = row.left_on ? null : todayIso();
  db.prepare("UPDATE contacts SET left_on = ? WHERE id = ?").run(leftOn, id);
  if (leftOn) recordChange(row.customer_id, current.id, "Recorded a departure", `${row.name} left`);
  refresh();
}

export async function toggleRenewalCheck(formData: FormData) {
  const current = await actor();
  const id = field(formData, "id");
  const done = field(formData, "done") === "1";
  const db = getDb();
  const row = db
    .prepare(
      `SELECT k.label, k.task_id, r.customer_id
       FROM renewal_checks k JOIN renewals r ON r.id = k.renewal_id
       WHERE k.id = ?`,
    )
    .get(id) as { label: string; task_id: string | null; customer_id: string } | undefined;
  if (!row) return;
  if (!done) {
    db.prepare("UPDATE renewal_checks SET done = 0 WHERE id = ?").run(id);
    refresh();
    return;
  }
  let taskId = row.task_id;
  if (!taskId) {
    taskId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO tasks (id, customer_id, title, status, due_date, priority, completed_at, assignee_id)
       VALUES (?, ?, ?, 'Not started', ?, 'Medium', NULL, ?)`,
    ).run(taskId, row.customer_id, row.label, isoDaysFromToday(7), current.id);
  }
  db.prepare("UPDATE renewal_checks SET done = 1, task_id = ? WHERE id = ?").run(taskId, id);
  recordChange(row.customer_id, current.id, "Completed a renewal step", row.label);
  refresh();
}

export async function createNote(formData: FormData) {
  const current = await actor();
  const customerId = field(formData, "customerId");
  const body = field(formData, "body");
  if (!customerId || !body) return;
  const db = getDb();
  const customer = db.prepare("SELECT id FROM customers WHERE id = ?").get(customerId);
  if (!customer) return;
  const contactId = field(formData, "contactId");
  const contact = contactId
    ? (db.prepare("SELECT id, name FROM contacts WHERE id = ? AND customer_id = ?").get(contactId, customerId) as { id: string; name: string } | undefined)
    : undefined;
  db.prepare("INSERT INTO notes (id, customer_id, author_id, contact_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    crypto.randomUUID(),
    customerId,
    current.id,
    contact?.id ?? null,
    body,
    new Date().toISOString(),
  );
  recordChange(customerId, current.id, "Added a note", contact ? `${contact.name}: ${body.slice(0, 120)}` : body.slice(0, 140));
  refresh();
}

export async function updateSavePlan(formData: FormData) {
  const current = await actor();
  const customerId = field(formData, "customerId");
  const actionText = field(formData, "action");
  const status = field(formData, "status");
  const dueDate = dateOrNull(formData, "dueDate");
  if (!customerId || !actionText || !isOneOf(status, SAVE_STATUSES)) return;
  const db = getDb();
  const customer = db.prepare("SELECT id FROM customers WHERE id = ?").get(customerId);
  if (!customer) return;
  const ownerId = chosenUser(field(formData, "ownerId"), current.id);
  const open = db.prepare("SELECT id FROM save_plans WHERE customer_id = ? AND status = 'Open'").get(customerId) as { id: string } | undefined;
  const now = new Date().toISOString();
  if (open) {
    db.prepare("UPDATE save_plans SET action = ?, owner_id = ?, due_date = ?, status = ?, updated_at = ? WHERE id = ?").run(
      actionText,
      ownerId,
      dueDate,
      status,
      now,
      open.id,
    );
  } else {
    db.prepare("INSERT INTO save_plans (id, customer_id, action, owner_id, due_date, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      crypto.randomUUID(),
      customerId,
      actionText,
      ownerId,
      dueDate,
      status,
      now,
    );
  }
  const label = status === "Saved" ? "Saved the account" : status === "Lost" ? "Lost the save" : "Updated the save plan";
  recordChange(customerId, current.id, label, actionText.slice(0, 140));
  refresh();
}

export async function dismissAlert(formData: FormData) {
  await actor();
  const id = field(formData, "id");
  getDb()
    .prepare("UPDATE alerts SET status = 'dismissed', dismissed_at = ? WHERE id = ? AND status = 'open'")
    .run(new Date().toISOString(), id);
  refresh();
}
