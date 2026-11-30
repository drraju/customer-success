import "server-only";

import type { Health } from "@/lib/constants";
import { isoDaysFromToday, todayIso } from "@/lib/dates";
import { getDb } from "@/lib/db";

const ROLES = ["Champion", "Executive sponsor"] as const;
const RANK: Record<Health, number> = { Healthy: 0, "Needs attention": 1, "At risk": 2 };

export type StakeholderSignal = {
  customerId: string;
  factor: (typeof ROLES)[number];
  health: Health;
  detail: string;
};

type Person = {
  id: string;
  customerId: string;
  name: string;
  email: string;
  role: (typeof ROLES)[number];
  leftOn: string | null;
  lastTouch: string | null;
};

function latest(left: string | null, right: string | null) {
  if (!left) return right;
  if (!right) return left;
  return left > right ? left : right;
}

export function stakeholderSignals(customerIds: string[]): StakeholderSignal[] {
  if (customerIds.length === 0) return [];
  const db = getDb();
  const today = todayIso();
  const quietBefore = isoDaysFromToday(-21);
  const marks = customerIds.map(() => "?").join(", ");
  const contacts = db
    .prepare(
      `SELECT id, customer_id, name, email, role, left_on
       FROM contacts
       WHERE customer_id IN (${marks}) AND role IN ('Champion', 'Executive sponsor')`,
    )
    .all(...customerIds) as Array<{
    id: string;
    customer_id: string;
    name: string;
    email: string;
    role: (typeof ROLES)[number];
    left_on: string | null;
  }>;
  const meetingTouch = new Map<string, string>();
  for (const row of db
    .prepare("SELECT contact_id, MAX(meeting_date) AS last_date FROM meetings WHERE contact_id IS NOT NULL AND meeting_date <= ? GROUP BY contact_id")
    .all(today) as Array<{ contact_id: string; last_date: string }>) {
    meetingTouch.set(row.contact_id, row.last_date);
  }
  const noteTouch = new Map<string, string>();
  for (const row of db
    .prepare(
      "SELECT contact_id, MAX(substr(created_at, 1, 10)) AS last_date FROM notes WHERE contact_id IS NOT NULL AND substr(created_at, 1, 10) <= ? GROUP BY contact_id",
    )
    .all(today) as Array<{ contact_id: string; last_date: string }>) {
    noteTouch.set(row.contact_id, row.last_date);
  }
  const emailTouch = new Map<string, string>();
  for (const row of db
    .prepare(
      `SELECT customer_id, lower(from_address) AS email, MAX(substr(sent_at, 1, 10)) AS last_date
       FROM emails WHERE from_address != '' GROUP BY customer_id, lower(from_address)`,
    )
    .all() as Array<{ customer_id: string; email: string; last_date: string }>) {
    emailTouch.set(`${row.customer_id}\0${row.email}`, row.last_date);
  }
  const created = new Map<string, string>();
  for (const row of db.prepare(`SELECT id, created_at FROM customers WHERE id IN (${marks})`).all(...customerIds) as Array<{
    id: string;
    created_at: string;
  }>) {
    created.set(row.id, row.created_at.slice(0, 10));
  }

  const people: Person[] = contacts.map((contact) => ({
    id: contact.id,
    customerId: contact.customer_id,
    name: contact.name,
    email: contact.email,
    role: contact.role,
    leftOn: contact.left_on,
    lastTouch: latest(
      latest(meetingTouch.get(contact.id) ?? null, noteTouch.get(contact.id) ?? null),
      contact.email ? (emailTouch.get(`${contact.customer_id}\0${contact.email.toLowerCase()}`) ?? null) : null,
    ),
  }));

  const signals: StakeholderSignal[] = [];
  for (const customerId of customerIds) {
    const opened = created.get(customerId) ?? today;
    for (const role of ROLES) {
      const group = people.filter((person) => person.customerId === customerId && person.role === role);
      if (group.length === 0) continue;
      const departed = group.find((person) => person.leftOn);
      if (departed) {
        signals.push({ customerId, factor: role, health: "At risk", detail: `${departed.name} left` });
        continue;
      }
      const silent = group.filter((person) => (person.lastTouch ? person.lastTouch < quietBefore : opened <= quietBefore));
      if (silent.length === 0 || silent.length < group.length) continue;
      const person = silent[0];
      signals.push({
        customerId,
        factor: role,
        health: "Needs attention",
        detail: person.lastTouch ? `No meeting, note, or email with ${person.name} in 21 days` : `No meeting, note, or email with ${person.name}`,
      });
    }
  }
  return signals;
}

export function syncStakeholderAlerts(customerIds: string[]) {
  if (customerIds.length === 0) return;
  const db = getDb();
  const wanted = stakeholderSignals(customerIds);
  const existing = db
    .prepare(
      `SELECT id, customer_id, factor, health, detail, status FROM alerts
       WHERE factor IN ('Champion', 'Executive sponsor')`,
    )
    .all() as Array<{ id: string; customer_id: string; factor: string; health: Health; detail: string; status: string }>;
  const byKey = new Map(existing.map((row) => [`${row.customer_id}\0${row.factor}`, row]));
  const seen = new Set<string>();
  const insert = db.prepare(
    "INSERT INTO alerts (id, customer_id, factor, health, detail, opened_at, status) VALUES (?, ?, ?, ?, ?, ?, 'open')",
  );
  const updateOpen = db.prepare("UPDATE alerts SET health = ?, detail = ? WHERE id = ?");
  const reopen = db.prepare("UPDATE alerts SET health = ?, detail = ?, status = 'open', dismissed_at = NULL, opened_at = ? WHERE id = ?");
  const now = new Date().toISOString();

  for (const signal of wanted) {
    const key = `${signal.customerId}\0${signal.factor}`;
    seen.add(key);
    const row = byKey.get(key);
    if (!row) {
      insert.run(crypto.randomUUID(), signal.customerId, signal.factor, signal.health, signal.detail, now);
      continue;
    }
    if (row.status === "dismissed" && RANK[signal.health] > RANK[row.health]) {
      reopen.run(signal.health, signal.detail, now, row.id);
      continue;
    }
    if (row.health !== signal.health || row.detail !== signal.detail) updateOpen.run(signal.health, signal.detail, row.id);
  }

  const owned = new Set(customerIds);
  const remove = db.prepare("DELETE FROM alerts WHERE id = ?");
  for (const row of existing) {
    if (!owned.has(row.customer_id)) continue;
    if (!seen.has(`${row.customer_id}\0${row.factor}`)) remove.run(row.id);
  }
}
