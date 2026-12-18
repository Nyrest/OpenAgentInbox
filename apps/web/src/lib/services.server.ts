import { AttachmentService, ConfigService, MessageService, MetricsService, ProviderService, SearchService, type AuthzService } from '@openagentinbox/core'
import type { Db } from '@openagentinbox/db'
import type { S3AttachmentStorage } from '@openagentinbox/storage'

export function createServices({ db, storage, authz, encryptionKey }: {
  db: Db
  storage: S3AttachmentStorage
  authz: AuthzService
  encryptionKey: string
}) {
  return {
    attachments: new AttachmentService(db, authz, storage),
    config: new ConfigService(db, authz, { encryptionKey }),
    messages: new MessageService(db, authz, storage, { encryptionKey }),
    metrics: new MetricsService(db, authz),
    providers: new ProviderService(db, authz, { encryptionKey }),
    search: new SearchService(db, authz, { encryptionKey }),
  }
}
