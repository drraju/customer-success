import "server-only";

import { getDb } from "@/lib/db";

export function recordChange(customerId: string | null, actorId: string | null, action: string, detail: string) {
  getDb()
    .prepare("INSERT INTO audit_log (id, customer_id, actor_id, action, detail, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(crypto.randomUUID(), customerId, actorId, action, detail, new Date().toISOString());
}
