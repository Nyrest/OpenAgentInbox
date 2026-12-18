import {
  automationRuns, automations, backgroundJobs, inboxes, labels, messageLabels, messages, outboxEvents, type ActionResult, type Db,
} from "@openagentinbox/db";
import { and, eq, sql } from "drizzle-orm";
import { explain, type Decisions, type MessageFacts } from "./automation-engine";
import { automationSchema } from "./automation-input";
import type { MailTransaction } from "./mail-storage";

export const MAIL_AUTOMATION_JOB = "mail.automation";
type Inbox = typeof inboxes.$inferSelect;
type Rule = typeof automations.$inferSelect;
const storedSchema = automationSchema.strip();

export async function parseStoredAutomation(db: Pick<Db, "update">, { migrated: _, ...row }: Rule) {
  const result = storedSchema.safeParse(row);
  if (result.success) return { ...row, ...result.data };
  if (row.enabled) {
    // A concurrent repair must not be disabled by an earlier read of the malformed revision.
    const [disabled] = await db.update(automations).set({
      enabled: false, updatedAt: new Date(), revision: row.revision + 1,
    }).where(and(eq(automations.organizationId, row.organizationId), eq(automations.id, row.id),
      eq(automations.revision, row.revision), eq(automations.name, row.name), eq(automations.enabled, true)))
      .returning({ id: automations.id });
    const issue = result.error.issues[0];
    if (disabled) console.warn(JSON.stringify({ event: "automation_disabled", automationId: row.id,
      organizationId: row.organizationId, reason: issue?.code, field: issue?.path.join(".") }));
  }
}

type RuleView = NonNullable<Awaited<ReturnType<typeof parseStoredAutomation>>>;

export async function enabledAutomations(tx: Pick<Db, "select" | "update">, inbox: Inbox, migratedOnly = false) {
  const rows = await tx.select().from(automations).where(and(eq(automations.organizationId, inbox.organizationId),
    eq(automations.enabled, true), sql`(${automations.inboxIds} is null or ${inbox.id} = any(${automations.inboxIds}))`,
    migratedOnly ? and(eq(automations.migrated, true), eq(automations.revision, 1)) : undefined,
  )).orderBy(automations.position);
  const rules: RuleView[] = [];
  for (const row of rows) {
    const rule = await parseStoredAutomation(tx, row);
    if (rule) rules.push(rule);
  }
  return rules;
}

type PlannedRule = RuleView & { unavailable?: boolean };
export function automationPlan(rules: RuleView[], facts: MessageFacts, decisions?: Decisions): PlannedRule[] {
  const plan: PlannedRule[] = [];
  for (const rule of rules) {
    const result = explain(rule.trigger, facts, decisions);
    if (result.conditions.some(c => c.unavailable)) {
      plan.push({ ...rule, unavailable: true });
      continue;
    }
    if (!result.matched) continue;
    if (rule.actions[0]?.type === "drop") return [rule, ...plan.filter(item => item.unavailable)];
    plan.push(rule);
    if (rule.stopProcessing) break;
  }
  return plan;
}

async function assignLabels(tx: MailTransaction, inboxId: string, messageId: string, names: string[], add: boolean) {
  for (const name of names) {
    if (add) await tx.insert(labels).values({ inboxId, name }).onConflictDoNothing();
    const [label] = await tx.select({ id: labels.id }).from(labels).where(and(eq(labels.inboxId, inboxId),
      sql`lower(${labels.name}) = lower(${name})`)).for("key share");
    if (!label) continue;
    if (add) await tx.insert(messageLabels).values({ inboxId, messageId, labelId: label.id }).onConflictDoNothing();
    else await tx.delete(messageLabels).where(and(eq(messageLabels.messageId, messageId), eq(messageLabels.labelId, label.id)));
  }
}

export async function applyAutomation(tx: MailTransaction, inbox: Inbox, messageId: string | null, rule: PlannedRule, legacy = false) {
  const { actions } = rule;
  const { organizationId, id: inboxId } = inbox;
  if (rule.unavailable) {
    await tx.insert(automationRuns).values({
      organizationId, automationId: rule.id, inboxId, messageId, revision: rule.revision,
      status: "failed", actionResults: [{ type: "decision", error: "decision_unavailable" }],
    }).onConflictDoNothing();
    return;
  }
  const actionResults: ActionResult[] = actions.map(({ id, type }) => ({
    actionId: id, type, status: type === "forward" || type === "autoReply" ? "queued" : "done",
  }));
  const [run] = await tx.insert(automationRuns).values({
    organizationId, automationId: rule.id, inboxId, messageId, revision: rule.revision,
    createdAt: new Date(), actionResults, status: messageId ? "applied" : "dropped",
  }).onConflictDoNothing().returning({ id: automationRuns.id });
  if (!run || !messageId) return;
  const now = new Date();
  const state: Partial<typeof messages.$inferInsert> = {};
  for (const action of actions) {
    switch (action.type) {
      case "markRead": state.readAt = action.value === false ? null : now; break;
      case "star": state.starred = true; break;
      case "archive":
        state.archivedAt = action.value === false ? null : now;
        if (state.archivedAt) state.spamAt = state.trashedAt = null;
        break;
      case "moveToTrash": state.trashedAt = now; state.spamAt = state.archivedAt = null; break;
      case "markSpam": state.spamAt = now; state.trashedAt = state.archivedAt = null; break;
      case "addLabels": case "removeLabels":
        await assignLabels(tx, inboxId, messageId, action.labelNames, action.type === "addLabels");
        break;
      case "autoReply": case "forward":
        await tx.insert(backgroundJobs).values({
          organizationId, jobType: MAIL_AUTOMATION_JOB,
          idempotencyKey: `automation:${rule.id}:${rule.revision}:${messageId}:${action.id}`,
          payload: { runId: run.id, messageId, actionId: action.id, legacy },
        });
    }
  }
  if (Object.keys(state).length) await tx.update(messages).set({ ...state, updatedAt: now })
    .where(and(eq(messages.inboxId, inboxId), eq(messages.id, messageId)));
  await tx.insert(outboxEvents).values({
    organizationId, inboxId, eventType: "automation.applied",
    metadata: { messageId, automationId: rule.id, revision: rule.revision },
  });
}
