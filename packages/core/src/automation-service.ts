import { isDeepStrictEqual } from "node:util";
import {
  aiProviderConfigs, attachments, automationRuns, automations, inboxAccessRules, inboxes, messageRecipients, messages, organization, type Db,
} from "@openagentinbox/db";
import { ValidationError, ForbiddenError, NotFoundError, paginationSchema, type ActorContext, type Pagination } from "@openagentinbox/shared";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { AuthzService } from "./authz";
import { AIProviderSettings, type SearchServiceOptions } from "./ai-search-provider";
import { decisionInput, type Decisions, storedMessageFacts, explain } from "./automation-engine";
import { parseStoredAutomation } from "./automation-execution";
import { automationSchema, decisionConditions, previewAutomationSchema, type Trigger,
  reorderAutomationsSchema, updateAutomationSchema } from "./automation-input";
import { compactPositions, isInboxAddressAllowed, visibleInboxPredicate } from "./inbox-service";
import { decodeMailCursor, mailPage, parseMailInput } from "./mail-input";
import type { MailTransaction } from "./mail-storage";

type Reader = Pick<Db, "select">;
export type Automation = NonNullable<Awaited<ReturnType<typeof parseStoredAutomation>>>;

async function view(db: Pick<Db, "update">, row: typeof automations.$inferSelect) {
  const parsed = await parseStoredAutomation(db, row);
  if (!parsed) throw new NotFoundError();
  return parsed;
}

function byId(org: string, id: string) {
  return and(eq(automations.organizationId, org), eq(automations.id, id));
}

async function lock(tx: MailTransaction, org: string) {
  const [found] = await tx.select({ id: organization.id }).from(organization).where(eq(organization.id, org)).for("update");
  if (!found) throw new ForbiddenError();
}

async function decisionEnabled(db: Reader) {
  const [row] = await db.select({ id: aiProviderConfigs.id }).from(aiProviderConfigs)
    .where(and(eq(aiProviderConfigs.kind, "decision"), eq(aiProviderConfigs.enabled, true))).limit(1);
  return !!row;
}

async function validateDecision(db: Reader, enabled: boolean, trigger: Trigger) {
  if (enabled && decisionConditions(trigger).length && !await decisionEnabled(db)) {
    throw new ValidationError("decision_model_missing", undefined, "decision_model_missing");
  }
}

export class AutomationService {
  private readonly ai: AIProviderSettings;
  constructor(private db: Db, private authz: AuthzService, options: SearchServiceOptions = {}) {
    this.ai = new AIProviderSettings(db, authz, options);
  }

  async hasDecisionModel(actor: ActorContext, org: string) {
    await this.authz.requireOrganization(actor, org, undefined, "automations:read");
    return decisionEnabled(this.db);
  }

  private async access(actor: ActorContext, org: string, manage: boolean, db: Reader) {
    this.authz.requireScope(actor, manage ? "automations:manage" : "automations:read");
    const { role } = await this.authz.organizationAccess(actor, org, undefined, db);
    const global = !actor.inboxIds && !actor.domainIds && (role === "owner" || role === "admin");
    const allowed = await db.select({ id: inboxes.id }).from(inboxes)
      .where(visibleInboxPredicate(actor, org, manage ? "manage" : "read"));
    const ids = new Set(allowed.map(row => row.id));
    const can = (scope: string[] | null) => scope === null ? global : scope.length > 0 && scope.every(id => ids.has(id));
    function requireScope(scope: string[] | null) {
      if (!can(scope)) throw new ForbiddenError();
    }
    return { can, requireScope, ids: [...ids] };
  }

  async requireManage(actor: ActorContext, org: string, inboxIds: string[] | null) {
    (await this.access(actor, org, true, this.db)).requireScope(inboxIds);
  }

  async list(actor: ActorContext, org: string, inboxId?: string) {
    const access = await this.access(actor, org, false, this.db);
    if (inboxId) access.requireScope([inboxId]);
    const rows = await this.db.select().from(automations).where(eq(automations.organizationId, org)).orderBy(automations.position);
    const visible: Automation[] = [];
    for (const row of rows) {
      if (!access.can(row.inboxIds) || (inboxId && row.inboxIds && !row.inboxIds.includes(inboxId))) continue;
      const parsed = await parseStoredAutomation(this.db, row);
      if (parsed) visible.push(parsed);
    }
    if (!visible.length) return [];
    const stats = await this.db.select({
      id: automationRuns.automationId, matchedCount: sql<number>`count(*)::int`,
      lastMatchedAt: sql<Date>`max(${automationRuns.createdAt})`.mapWith(automationRuns.createdAt),
    }).from(automationRuns).where(and(eq(automationRuns.organizationId, org),
      sql`${automationRuns.actionResults}->0->>'type' is distinct from 'decision'`,
      inArray(automationRuns.automationId, visible.map(row => row.id)), inArray(automationRuns.inboxId, access.ids)))
      .groupBy(automationRuns.automationId);
    const counts = new Map(stats.map(row => [row.id, row]));
    return visible.map(row => ({ ...row, matchedCount: counts.get(row.id)?.matchedCount ?? 0,
      lastMatchedAt: counts.get(row.id)?.lastMatchedAt ?? null }));
  }

  private async find(db: Reader, org: string, id: string) {
    const [row] = await db.select().from(automations).where(byId(org, id));
    if (!row) throw new NotFoundError();
    return row;
  }

  async get(actor: ActorContext, org: string, id: string) {
    const access = await this.access(actor, org, false, this.db);
    const row = await this.find(this.db, org, id);
    access.requireScope(row.inboxIds);
    return view(this.db, row);
  }

  async create(actor: ActorContext, org: string, input: z.input<typeof automationSchema>) {
    const data = parseMailInput(automationSchema, input);
    return this.db.transaction(async tx => {
      await lock(tx, org);
      (await this.access(actor, org, true, tx)).requireScope(data.inboxIds);
      await validateDecision(tx, data.enabled ?? true, data.trigger);
      const position = await tx.$count(automations, eq(automations.organizationId, org));
      const [row] = await tx.insert(automations).values({ ...data, organizationId: org, position, createdBy: actor.userId }).returning();
      return view(tx, row!);
    });
  }

  async update(actor: ActorContext, org: string, id: string, input: z.input<typeof updateAutomationSchema>) {
    const data = parseMailInput(updateAutomationSchema, input);
    return this.db.transaction(async tx => {
      await lock(tx, org);
      const access = await this.access(actor, org, true, tx);
      const current = await this.find(tx, org, id);
      access.requireScope(current.inboxIds);
      if (data.inboxIds !== undefined) access.requireScope(data.inboxIds);
      await validateDecision(tx, data.enabled ?? current.enabled, data.trigger ?? parseMailInput(automationSchema.shape.trigger, current.trigger));
      const bump = (["trigger", "actions", "inboxIds", "stopProcessing", "enabled"] as const)
        .some(key => data[key] !== undefined && !isDeepStrictEqual(data[key], current[key]));
      const [row] = await tx.update(automations).set({ ...data, updatedAt: new Date(),
        revision: current.revision + Number(bump),
      }).where(byId(org, id)).returning();
      return view(tx, row!);
    });
  }

  async remove(actor: ActorContext, org: string, id: string) {
    await this.db.transaction(async tx => {
      await lock(tx, org);
      const access = await this.access(actor, org, true, tx);
      const row = await this.find(tx, org, id);
      access.requireScope(row.inboxIds);
      await tx.delete(automations).where(byId(org, id));
      await compactPositions(tx, org);
    });
  }

  async reorder(actor: ActorContext, org: string, input: { ids: string[] }) {
    const { ids } = parseMailInput(reorderAutomationsSchema, input);
    await this.db.transaction(async tx => {
      await lock(tx, org);
      const access = await this.access(actor, org, true, tx);
      const selected = and(eq(automations.organizationId, org), inArray(automations.id, ids));
      const rows = await tx.select().from(automations).where(selected).orderBy(automations.position);
      if (rows.length !== ids.length) throw new NotFoundError();
      for (const row of rows) access.requireScope(row.inboxIds);
      // Reserve their slots without colliding with the immediate unique constraint.
      await tx.update(automations).set({ position: sql`-1 - ${automations.position}` }).where(selected);
      for (const [index, id] of ids.entries()) {
        await tx.update(automations).set({ position: rows[index]!.position, updatedAt: new Date() }).where(byId(org, id));
      }
    });
  }

  async runs(actor: ActorContext, org: string, id: string, input: Partial<Pagination> = {}) {
    const { limit, cursor } = parseMailInput(paginationSchema, input);
    const after = decodeMailCursor(cursor);
    const access = await this.access(actor, org, false, this.db);
    access.requireScope((await this.find(this.db, org, id)).inboxIds);
    const rows = await this.db.select().from(automationRuns).where(and(eq(automationRuns.organizationId, org),
      eq(automationRuns.automationId, id), inArray(automationRuns.inboxId, access.ids),
      after ? or(lt(automationRuns.createdAt, after[0]), and(eq(automationRuns.createdAt, after[0]), lt(automationRuns.id, after[1]))) : undefined,
    )).orderBy(desc(automationRuns.createdAt), desc(automationRuns.id)).limit(limit + 1);
    return mailPage(rows, limit, row => row.createdAt);
  }

  async preview(actor: ActorContext, org: string, input: z.input<typeof previewAutomationSchema>) {
    const { automation, inboxId, limit = 50 } = parseMailInput(previewAutomationSchema, input);
    this.authz.requireScope(actor, "messages:read");
    const access = await this.access(actor, org, false, this.db);
    access.requireScope(automation.inboxIds);
    const ids = automation.inboxIds ?? access.ids;
    if (inboxId && !ids.includes(inboxId)) throw new ForbiddenError();
    const rows = await this.db.select({
      id: messages.id, inboxId: messages.inboxId, email: inboxes.email, envelopeRecipient: messages.envelopeRecipient,
      envelopeSender: messages.envelopeSender,
      fromAddress: messages.fromAddress, fromName: messages.fromName, subject: messages.subject,
      headersJson: messages.headersJson, replyTo: messages.replyTo, rawSize: messages.rawSize, createdAt: messages.createdAt,
      textBody: sql<string | null>`left(${messages.textBody}, 262144)`,
      htmlBody: sql<string | null>`case when ${messages.textBody} is null then left(${messages.htmlBody}, 262144) end`,
    }).from(messages)
      .innerJoin(inboxes, eq(inboxes.id, messages.inboxId)).where(and(eq(messages.organizationId, org),
        eq(messages.direction, "inbound"), inArray(messages.inboxId, inboxId ? [inboxId] : ids)))
      .orderBy(desc(messages.createdAt), desc(messages.id)).limit(limit);
    const messageIds = rows.map(row => row.id);
    const recipients = await this.db.select().from(messageRecipients).where(inArray(messageRecipients.messageId, messageIds));
    const parts = await this.db.select({ messageId: attachments.messageId, mimeType: attachments.mimeType,
      filename: attachments.filename, contentDisposition: attachments.contentDisposition }).from(attachments)
      .where(inArray(attachments.messageId, messageIds));
    const facts = rows.map(m => storedMessageFacts(m, m.email, recipients.filter(r => r.messageId === m.id),
      parts.filter(p => p.messageId === m.id)));
    const leaves = decisionConditions(automation.trigger);
    const answers: Decisions[] = [];
    if (leaves.length) {
      const manage = await this.access(actor, org, true, this.db).catch(error => {
        if (!(error instanceof ForbiddenError)) throw error;
        return null;
      });
      if (manage) {
        const policies = await this.db.select().from(inboxAccessRules).where(and(
          inArray(inboxAccessRules.inboxId, rows.slice(0, 10).map(row => row.inboxId)), eq(inboxAccessRules.operation, "receive"),
        ));
        let next = 0;
        const worker = async () => {
          while (next < Math.min(10, rows.length)) {
            const index = next++;
            const row = rows[index]!;
            if (!manage.can([row.inboxId])) continue;
            const rules = policies.filter(rule => rule.inboxId === row.inboxId);
            if (!isInboxAddressAllowed(rules, "receive", row.fromAddress) ||
              (row.envelopeSender && !isInboxAddressAllowed(rules, "receive", row.envelopeSender))) continue;
            const request = decisionInput(facts[index]!, leaves);
            try { answers[index] = await this.ai.decide(request); }
            catch { answers[index] = new Map(request.questions.map(q => [q.key, "error" as const])); }
          }
        };
        await Promise.all([worker(), worker(), worker()]);
      }
    }
    return rows.map((m, index) => {
      return { messageId: m.id, inboxId: m.inboxId, subject: m.subject, fromAddress: m.fromAddress,
        fromName: m.fromName, createdAt: m.createdAt, ...explain(automation.trigger, facts[index]!, answers[index]) };
    });
  }
}
