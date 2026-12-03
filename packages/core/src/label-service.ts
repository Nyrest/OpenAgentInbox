import { labels, type Db } from "@openagentinbox/db";
import { ConflictError, NotFoundError, type ActorContext } from "@openagentinbox/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { mailIdSchema, parseMailInput } from "./mail-input";

export const inboxLabelInputSchema = z.strictObject({
  inboxId: mailIdSchema,
  name: z.string().trim().min(1).max(100),
  color: z.string().regex(/^#[\da-f]{6}$/i).optional(),
});

export class LabelService {
  constructor(private readonly db: Db, private readonly authz: AuthzService) {}

  async list(actor: ActorContext, inboxId: string) {
    await this.authz.requireInbox(actor, inboxId, "read", "messages:read");
    return this.db.select().from(labels).where(eq(labels.inboxId, inboxId)).orderBy(labels.name, labels.id);
  }

  async create(actor: ActorContext, input: z.input<typeof inboxLabelInputSchema>) {
    const data = parseMailInput(inboxLabelInputSchema, input);
    return this.db.transaction(async (tx) => {
      await this.authz.requireInbox(actor, data.inboxId, "manage", "labels:manage", tx);
      const [label] = await tx.insert(labels).values(data).onConflictDoNothing().returning();
      if (!label) throw new ConflictError("Label name is already in use");
      return label;
    });
  }

  async remove(actor: ActorContext, inboxId: string, labelId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.authz.requireInbox(actor, inboxId, "manage", "labels:manage", tx);
      const [removed] = await tx.delete(labels).where(and(eq(labels.inboxId, inboxId), eq(labels.id, labelId)))
        .returning({ id: labels.id });
      if (!removed) throw new NotFoundError();
    });
  }
}
