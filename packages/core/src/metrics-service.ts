import {
  deliveryEvents, domains, inboxes, outboundAttempts, outboxEvents, providerConnections, type Db,
} from "@openagentinbox/db";
import { metricsSchema, ValidationError, type ActorContext, type Metrics } from "@openagentinbox/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthzService } from "./authz";
import { visibleInboxPredicate } from "./inbox-service";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const durations = { "24h": day, "7d": 7 * day, "30d": 30 * day, "90d": 90 * day };
const id = z.string().min(1).max(128);
export const metricsQuerySchema = z.strictObject({
  period: z.enum(["24h", "7d", "30d", "90d", "custom"]).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  inboxId: id.optional(),
  domainId: id.optional(),
  providerId: id.optional(),
  granularity: z.enum(["hour", "day"]).optional(),
}).refine(({ period, from, to }) => {
  if (!from && !to) return period !== "custom";
  if (!from || !to) return false;
  const duration = Date.parse(to) - Date.parse(from);
  return duration > 0 && duration <= 366 * day;
});

type MetricsQuery = z.output<typeof metricsQuerySchema>;
type Totals = Metrics;
type MetricKind = "organization" | "series" | "inbox" | "domain" | "provider";
type MetricView = "all" | "summary" | "series" | "breakdowns";
const metricKinds: Record<MetricView, readonly MetricKind[]> = {
  all: ["organization", "series", "inbox", "domain", "provider"],
  summary: ["organization"],
  series: ["series"],
  breakdowns: ["organization", "inbox", "domain", "provider"],
};
type MetricRow = {
  kind: MetricKind;
  key: string;
  unique_outbound_messages: number;
  total_recipients: number;
  submission_attempts: number;
  accepted_count: number;
  delivered_count: number;
  bounced_count: number;
  complained_count: number;
  deferred_count: number;
  failed_count: number;
  unknown_count: number;
  complaint_numerator: number;
  complaint_denominator: number;
  inbound_count: number;
  scheduled_count: number;
  queued_count: number;
  source_updated_at: string | Date | null;
};
type Period = { from: Date; to: Date };
type Breakdown = { id: string; totals: Totals; availability: Availability };
type Availability = { delivery: boolean; complaints: boolean };

const zero = (): Totals => ({
  uniqueOutboundMessages: 0, totalRecipients: 0, submissionAttempts: 0, acceptedCount: 0,
  deliveredCount: 0, bouncedCount: 0, complainedCount: 0, deferredCount: 0, failedCount: 0, unknownCount: 0,
  deliveryRate: null, complaintRate: null, inboundCount: 0, scheduledCount: 0, queuedCount: 0,
});

function totals(row?: MetricRow): Totals {
  if (!row) return zero();
  const deliveryDenominator = row.delivered_count + row.bounced_count;
  return metricsSchema.parse({
    uniqueOutboundMessages: row.unique_outbound_messages,
    totalRecipients: row.total_recipients,
    submissionAttempts: row.submission_attempts,
    acceptedCount: row.accepted_count,
    deliveredCount: row.delivered_count,
    bouncedCount: row.bounced_count,
    complainedCount: row.complained_count,
    deferredCount: row.deferred_count,
    failedCount: row.failed_count,
    unknownCount: row.unknown_count,
    deliveryRate: deliveryDenominator ? row.delivered_count / deliveryDenominator : null,
    complaintRate: row.complaint_denominator ? row.complaint_numerator / row.complaint_denominator : null,
    inboundCount: row.inbound_count,
    scheduledCount: row.scheduled_count,
    queuedCount: row.queued_count,
  });
}

function availability(result: Totals): Availability {
  return { delivery: result.deliveryRate !== null, complaints: result.complaintRate !== null };
}

function dateRange(input: MetricsQuery, now: Date): Period {
  if (input.from && input.to) return { from: new Date(input.from), to: new Date(input.to) };
  const selection = input.period && input.period !== "custom" ? input.period : "7d";
  return { from: new Date(now.getTime() - durations[selection]), to: now };
}

export class MetricsService {
  constructor(private readonly db: Db, private readonly authz: AuthzService) {}

  async overview(
    actor: ActorContext, organizationId: string, input: z.input<typeof metricsQuerySchema> = {}, view: MetricView = "all",
  ) {
    this.authz.requireScope(actor, "metrics:read");
    const query = metricsQuerySchema.safeParse(input);
    if (!query.success) throw new ValidationError("Invalid metrics range");
    if (actor.inboxIds === undefined) await this.authz.requireOrganization(actor, organizationId, undefined, "metrics:read");
    if (query.data.inboxId) {
      const allowed = await this.authz.requireInbox(actor, query.data.inboxId, "read", "metrics:read");
      if (allowed.organizationId !== organizationId) throw new ValidationError("Inbox does not match organization");
    }
    const now = new Date();
    const current = dateRange(query.data, now);
    const duration = current.to.getTime() - current.from.getTime();
    const previous = { from: new Date(current.from.getTime() - duration), to: current.from };
    const granularity = query.data.granularity ?? (duration <= day ? "hour" : "day");
    if (granularity === "hour" && duration > 31 * day) throw new ValidationError("Hourly metrics range is too long");
    const bucket = granularity === "hour" ? hour : day;
    const kinds = metricKinds[view];

    const [rows, comparisonRows] = await Promise.all([
      this.read(actor, organizationId, query.data, current, bucket, kinds),
      view === "all" || view === "summary"
        ? this.read(actor, organizationId, query.data, previous, bucket, metricKinds.summary)
        : [],
    ]);
    const summary = rows.find(({ kind }) => kind === "organization");
    const result = totals(summary);
    const previousTotals = totals(comparisonRows[0]);
    const seriesBuckets = new Map(rows.filter(({ kind }) => kind === "series").map((row) => [Number(row.key), row]));
    const series = [];
    if (kinds.includes("series")) {
      for (let start = Math.floor(current.from.getTime() / bucket) * bucket; start < current.to.getTime(); start += bucket) {
        series.push({ start: new Date(start).toISOString(), totals: totals(seriesBuckets.get(start / bucket)) });
      }
    }
    const group = (kind: MetricKind): Breakdown[] => rows.filter((row) => row.kind === kind).map((row) => {
      const result = totals(row);
      return { id: row.key, totals: result, availability: availability(result) };
    });
    const providerGroups = group("provider");
    const providerInfo = providerGroups.length ? await this.db.select({
      id: providerConnections.id, name: providerConnections.name, driver: providerConnections.driver,
      health: providerConnections.health,
      lastHealthCheckAt: providerConnections.lastHealthCheckAt,
    }).from(providerConnections).where(and(eq(providerConnections.organizationId, organizationId),
      inArray(providerConnections.id, providerGroups.map(({ id }) => id)))) : [];
    return {
      totals: result,
      series,
      updatedAt: now.toISOString(),
      from: current.from.toISOString(),
      to: current.to.toISOString(),
      granularity,
      availability: availability(result),
      dataFreshness: summary?.source_updated_at ? new Date(summary.source_updated_at).toISOString() : null,
      comparison: { from: previous.from.toISOString(), to: previous.to.toISOString(),
        totals: previousTotals, availability: availability(previousTotals) },
      breakdowns: {
        organization: [{ id: organizationId, totals: result, availability: availability(result) }],
        inbox: group("inbox"),
        domain: group("domain"),
        provider: providerGroups.map((group) => ({ ...group, provider: providerInfo.find(({ id }) => id === group.id) ?? null })),
      },
    };
  }

  /** Link early provider callbacks when the outbound attempt becomes visible. Ambiguous IDs remain unmatched. */
  async reconcile(limit = 1_000): Promise<number> {
    const batchSize = z.number().int().min(1).max(10_000).parse(limit);
    const result = await this.db.execute<{ id: string }>(sql`
      with pending as (
        select e.id, matched.attempt_id
        from ${deliveryEvents} e
        cross join lateral (
          select min(a.id) as attempt_id
          from ${outboundAttempts} a
          where a.provider_connection_id = e.provider_connection_id
            and a.provider_message_id = e.provider_message_id
          having count(*) = 1
        ) matched
        where e.outbound_attempt_id is null and e.provider_message_id is not null
        order by e.created_at, e.id limit ${batchSize}
        for update of e skip locked
      ), linked as (
        update ${deliveryEvents} e set outbound_attempt_id = pending.attempt_id
        from pending where e.id = pending.id
        returning e.id, e.status, e.outbound_attempt_id
      )
      insert into ${outboxEvents} (id, organization_id, inbox_id, event_type, metadata)
      select gen_random_uuid()::text, a.organization_id, a.inbox_id,
        case when linked.status in ('delivered', 'bounced', 'complained') then 'message.' else 'delivery.' end || linked.status::text,
        jsonb_build_object('messageId', a.message_id, 'deliveryEventIds', jsonb_build_array(linked.id))
      from linked join ${outboundAttempts} a on a.id = linked.outbound_attempt_id
      returning id
    `);
    return result.rows.length;
  }

  private async read(
    actor: ActorContext, organizationId: string, query: MetricsQuery, window: Period, bucket: number, kinds: readonly MetricKind[],
  ): Promise<MetricRow[]> {
    const from = window.from.toISOString();
    const to = window.to.toISOString();
    const providerFilter = query.providerId ?? null;
    const facetFilter = sql`g.kind in (${sql.join(kinds.map((kind) => sql`${kind}`), sql`, `)})`;
    const base = await this.db.execute<MetricRow>(sql`
      with visible as (
        select ${inboxes.id} as id, ${inboxes.domainId} as domain_id, ${domains.sendProviderId} as send_provider_id
        from ${inboxes}
        inner join ${domains} on ${domains.id} = ${inboxes.domainId} and ${domains.organizationId} = ${inboxes.organizationId}
        where ${and(
          visibleInboxPredicate(actor, organizationId),
          query.inboxId ? eq(inboxes.id, query.inboxId) : undefined,
          query.domainId ? eq(inboxes.domainId, query.domainId) : undefined,
        )}
      ),
      attempts_in_range as (
        select a.*, visible.domain_id,
          coalesce(p.capabilities->>'supportsComplaintEvents' = 'true', false) as can_report_complaints
        from outbound_attempts a
        inner join visible on visible.id = a.inbox_id
        inner join provider_connections p on p.id = a.provider_connection_id and p.organization_id = a.organization_id
        where a.organization_id = ${organizationId}
          and a.created_at >= ${from}::timestamptz and a.created_at < ${to}::timestamptz
          and (${providerFilter}::text is null or a.provider_connection_id = ${providerFilter})
      ),
      complaint_reporting_providers as (
        select distinct a.provider_connection_id
        from delivery_events e inner join attempts_in_range a on a.id = e.outbound_attempt_id
        where e.status = 'complained' and e.recipient_address is not null
          and e.occurred_at >= ${from}::timestamptz and e.occurred_at < ${to}::timestamptz
      ),
      grouped_attempts as (
        select g.kind, g.key, a.* from attempts_in_range a
        cross join lateral (values
          ('organization', ${organizationId}::text),
          ('series', floor(extract(epoch from a.created_at) * 1000 / ${bucket})::text),
          ('inbox', a.inbox_id), ('domain', a.domain_id), ('provider', a.provider_connection_id)
        ) g(kind, key)
        where g.key is not null and ${facetFilter}
      ),
      attempt_counts as (
        select kind, key, count(*)::int as attempts, count(distinct message_id)::int as messages,
          max(updated_at) as source_updated_at
        from grouped_attempts group by kind, key
      ),
      recipients as (
        select distinct message_id, lower(email) as address
        from message_recipients where message_id in (select message_id from attempts_in_range)
      ),
      event_evidence as (
        select distinct on (e.outbound_attempt_id, lower(e.recipient_address))
          e.outbound_attempt_id as attempt_id, lower(e.recipient_address) as address,
          bool_or(e.status = 'accepted') over recipient_events as accepted,
          bool_or(e.status = 'complained') over recipient_events as complained,
          max(e.created_at) over recipient_events as source_updated_at,
          nullif(e.status::text, 'complained') as latest_status
        from delivery_events e inner join attempts_in_range a on a.id = e.outbound_attempt_id
        where e.recipient_address is not null
          and e.occurred_at >= ${from}::timestamptz and e.occurred_at < ${to}::timestamptz
        window recipient_events as (partition by e.outbound_attempt_id, lower(e.recipient_address))
        order by e.outbound_attempt_id, lower(e.recipient_address), (e.status = 'complained'),
          (e.status in ('delivered', 'bounced')) desc, e.occurred_at desc,
          (e.provider_event_type is not distinct from 'local.retry-abandoned') desc, (e.status <> 'unknown') desc,
          e.created_at desc, e.id desc
      ),
      recipient_attempts as (
        select a.kind, a.key, a.message_id, r.address, a.attempt_number,
          (a.can_report_complaints or reporting.provider_connection_id is not null) as can_report_complaints,
          coalesce(e.accepted, false) as accepted, coalesce(e.complained, false) as complained,
          (a.recipient_addresses is not null or e.attempt_id is not null) as has_recipient_evidence,
          coalesce(e.latest_status, a.status::text) as latest_status, e.source_updated_at
        from grouped_attempts a inner join recipients r on r.message_id = a.message_id
          and (a.recipient_addresses is null or r.address = any(a.recipient_addresses))
        left join event_evidence e on e.attempt_id = a.id and e.address = r.address
        left join complaint_reporting_providers reporting on reporting.provider_connection_id = a.provider_connection_id
      ),
      recipient_states as (
        select distinct on (r.kind, r.key, r.message_id, r.address)
          r.kind, r.key, r.message_id, r.address,
          bool_or(r.accepted) over (partition by r.kind, r.key, r.message_id, r.address) as any_accepted,
          bool_or(r.complained) over (partition by r.kind, r.key, r.message_id, r.address) as any_complaint,
          r.complained as latest_attempt_complained, r.can_report_complaints,
          r.latest_status,
          max(r.source_updated_at) over (partition by r.kind, r.key, r.message_id, r.address) as source_updated_at
        from recipient_attempts r
        order by r.kind, r.key, r.message_id, r.address, r.has_recipient_evidence desc, r.attempt_number desc
      ),
      recipient_counts as (
        select kind, key, count(*)::int as recipients,
          count(*) filter (where any_accepted)::int as accepted,
          count(*) filter (where latest_status = 'delivered')::int as delivered,
          count(*) filter (where latest_status = 'bounced')::int as bounced,
          count(*) filter (where any_complaint)::int as complained,
          count(*) filter (where latest_status = 'deferred')::int as deferred,
          count(*) filter (where latest_status = 'failed')::int as failed,
          count(*) filter (where latest_status in ('accepted', 'unknown'))::int as unknown,
          count(*) filter (where latest_status = 'delivered' and can_report_complaints and latest_attempt_complained)::int as complaint_numerator,
          count(*) filter (where latest_status = 'delivered' and can_report_complaints)::int as complaint_denominator,
          max(source_updated_at) as source_updated_at
        from recipient_states group by kind, key
      ),
      active_schedules as (
        select s.inbox_id, s.message_id, s.created_at, s.updated_at, visible.domain_id, visible.send_provider_id
        from scheduled_messages s inner join visible on visible.id = s.inbox_id
        where s.status = 'scheduled'
      ),
      other_activity as (
        select visible.id as inbox_id, visible.domain_id,
          case when m.direction = 'outbound' then visible.send_provider_id else m.inbound_provider_connection_id end as provider_id,
          case when m.direction = 'inbound' then m.created_at else m.message_at end as at, m.updated_at as source_updated_at,
          m.direction = 'inbound' as inbound, (m.status in ('queued', 'sending')) as queued, false as scheduled
        from messages m inner join visible on visible.id = m.inbox_id
        where (m.direction = 'inbound' and m.created_at >= ${from}::timestamptz and m.created_at < ${to}::timestamptz)
          or (m.direction = 'outbound' and m.message_at >= ${from}::timestamptz and m.message_at < ${to}::timestamptz
            and m.status in ('queued', 'sending') and not exists (
            select 1 from active_schedules s where s.inbox_id = m.inbox_id and s.message_id = m.id
          ))
        union all
        select s.inbox_id, s.domain_id, s.send_provider_id, s.created_at, s.updated_at,
          false, false, true
        from active_schedules s
        where s.created_at >= ${from}::timestamptz and s.created_at < ${to}::timestamptz
      ),
      other_counts as (
        select g.kind, g.key, count(*) filter (where o.inbound)::int as inbound,
          count(*) filter (where o.queued)::int as queued, count(*) filter (where o.scheduled)::int as scheduled,
          max(o.source_updated_at) as source_updated_at
        from other_activity o
        cross join lateral (values
          ('organization', ${organizationId}::text), ('series', floor(extract(epoch from o.at) * 1000 / ${bucket})::text),
          ('inbox', o.inbox_id), ('domain', o.domain_id), ('provider', o.provider_id)
        ) g(kind, key)
        where g.key is not null and ${facetFilter}
          and (${providerFilter}::text is null or o.provider_id = ${providerFilter})
        group by g.kind, g.key
      ),
      facets as (
        select kind, key from attempt_counts union select kind, key from other_counts
      )
      select f.kind, f.key,
        coalesce(a.messages, 0) as unique_outbound_messages,
        coalesce(r.recipients, 0) as total_recipients,
        coalesce(a.attempts, 0) as submission_attempts,
        coalesce(r.accepted, 0) as accepted_count,
        coalesce(r.delivered, 0) as delivered_count,
        coalesce(r.bounced, 0) as bounced_count,
        coalesce(r.complained, 0) as complained_count,
        coalesce(r.deferred, 0) as deferred_count,
        coalesce(r.failed, 0) as failed_count,
        coalesce(r.unknown, 0) as unknown_count,
        coalesce(r.complaint_numerator, 0) as complaint_numerator,
        coalesce(r.complaint_denominator, 0) as complaint_denominator,
        coalesce(o.inbound, 0) as inbound_count,
        coalesce(o.scheduled, 0) as scheduled_count,
        coalesce(o.queued, 0) as queued_count,
        greatest(a.source_updated_at, r.source_updated_at, o.source_updated_at) as source_updated_at
      from facets f
      left join attempt_counts a on a.kind = f.kind and a.key = f.key
      left join recipient_counts r on r.kind = f.kind and r.key = f.key
      left join other_counts o on o.kind = f.kind and o.key = f.key
      order by f.kind, f.key
    `);
    return base.rows;
  }
}
