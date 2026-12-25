import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import journal from "../migrations/meta/_journal.json";

test("upgrades populated mail tables without inferring credentials for legacy attempts", async () => {
  const db = new PGlite();
  const migration = (tag: string) => readFile(new URL(`../migrations/${tag}.sql`, import.meta.url), "utf8");
  try {
    for (const entry of journal.entries.slice(0, 11)) await db.exec(await migration(entry.tag));
    await db.exec(`
      insert into organization (id, name, slug) values ('org', 'org', 'org');
      insert into provider_connections (id, organization_id, driver, name, encrypted_config)
        values ('provider', 'org', 'resend', 'sender', '{"encrypted":"fixture"}');
      insert into domains (id, organization_id, name) values ('domain', 'org', 'example.org');
      insert into inboxes (id, organization_id, domain_id, email) values ('box', 'org', 'domain', 'me@example.org');
      insert into threads (id, organization_id, inbox_id) values ('thread', 'org', 'box');
      insert into messages (id, organization_id, inbox_id, thread_id, raw_storage_key, from_address, direction, status, "references")
        values ('mail', 'org', 'box', 'thread', 'raw', 'me@example.org', 'outbound', 'queued', '{<parent@example.org>}');
      insert into outbound_attempts (id, organization_id, inbox_id, message_id, provider_connection_id,
        attempt_number, idempotency_key, status, response_code) values
        ('1', 'org', 'box', 'mail', 'provider', 1, 'key', 'deferred', '429'),
        ('2', 'org', 'box', 'mail', 'provider', 2, 'key', 'deferred', 'timeout'),
        ('3', 'org', 'box', 'mail', 'provider', 3, 'key', 'deferred', 'ECONNREFUSED');
      insert into scheduled_messages (id, inbox_id, message_id, idempotency_key, scheduled_at)
        values ('schedule', 'box', 'mail', 'key', now());
      insert into attachments (id, message_id, storage_key, mime_type, size) values ('part', 'mail', 'file', 'text/plain', 1);
      insert into background_jobs (id, organization_id, job_type, status, payload)
        values ('job', 'org', 'mail.extract', 'failed', '{"attachmentId":"part"}');
    `);
    for (const size of [4096, 102400]) {
      const id = `<${randomBytes(size).toString("base64url").slice(0, size)}@example.org>`;
      await db.query(`insert into messages (id, organization_id, inbox_id, thread_id, raw_storage_key,
        from_address, direction, status, in_reply_to, "references")
        values ($1, 'org', 'box', 'thread', 'raw', 'me@example.org', 'inbound', 'received', $2, array[$2]::text[])`,
        [String(size), id]);
      // The pre-upgrade header index already prevents these Message-IDs being saved.
      await expect(db.query("update messages set message_id = $1 where id = $2", [id, String(size)])).rejects.toThrow(/index row/);
    }
    const upgrade = await migration(journal.entries[11]!.tag);
    await db.transaction(async tx => { await tx.exec(upgrade); });
    await db.exec("update messages set message_id = in_reply_to, delivered_message_id = in_reply_to");
    expect((await db.query("select id from outbound_attempts where retry_config_hash is null order by id")).rows)
      .toEqual([{ id: "1" }, { id: "2" }, { id: "3" }]);
    expect((await db.query("select extraction_status from attachments")).rows).toEqual([{ extraction_status: "failed" }]);
    expect((await db.query("update scheduled_messages set status = 'unknown' returning message_id")).rows)
      .toEqual([{ message_id: "mail" }]);

    await db.exec(`insert into messages (id, organization_id, inbox_id, thread_id, raw_storage_key, from_address,
        direction, status, message_id, delivered_message_id, in_reply_to, "references")
      select 'row-' || i, 'org', 'box', 'thread', 'raw', 'me@example.org', 'inbound', 'received',
        i::text, i::text, i::text, array[i::text] from generate_series(1, 3000) i;
      analyze messages; set enable_seqscan = off;`);
    const plan = async (filter: string) => JSON.stringify((await db.query(`
      explain select thread_id from messages where inbox_id = 'box' and (${filter})`, ["123"])).rows);
    const reverse = await plan(`
      md5(in_reply_to) = md5($1) and in_reply_to = $1 or
      message_id_digests("references") @> array[md5($1)] and "references" @> array[$1]::text[]`);
    expect(reverse).toContain("message_in_reply_to_idx");
    expect(reverse).toContain("message_references_idx");
    const forward = await plan(`
      md5(message_id) = any(message_id_digests(array[$1])) and message_id = any(array[$1]) or
      md5(delivered_message_id) = any(message_id_digests(array[$1])) and delivered_message_id = any(array[$1])`);
    expect(forward).toContain("message_header_id_idx");
    expect(forward).toContain("message_delivered_header_id_idx");
  } finally {
    await db.close();
  }
}, 30_000);
