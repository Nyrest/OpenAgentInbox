import type {
  AttachmentService, AutomationService, AuthzService, DomainService, DomainSetupService, DraftService, EventService, InboxService,
  LabelService, MessageService, MetricsService, ProviderService, SearchService,
} from "@openagentinbox/core";
import type { Db } from "@openagentinbox/db";

export interface TransportServices {
  db: Db;
  authz: AuthzService;
  attachments: AttachmentService;
  domains: DomainService;
  domainSetup: DomainSetupService;
  drafts: DraftService;
  events: EventService;
  automations: AutomationService;
  inboxes: InboxService;
  labels: LabelService;
  messages: MessageService;
  metrics: MetricsService;
  providers: ProviderService;
  search: SearchService;
}
