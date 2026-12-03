import type {
  AttachmentService, AuthzService, DomainService, DraftService, EventService, InboxService,
  LabelService, MessageService, MetricsService, SearchService,
} from "@openagentinbox/core";
import type { Db } from "@openagentinbox/db";

export interface TransportServices {
  db: Db;
  authz: AuthzService;
  attachments: AttachmentService;
  domains: DomainService;
  drafts: DraftService;
  events: EventService;
  inboxes: InboxService;
  labels: LabelService;
  messages: MessageService;
  metrics: MetricsService;
  search: SearchService;
}
