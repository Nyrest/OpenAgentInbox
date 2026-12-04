export type ProviderFieldSpec = {
  key: string
  labelKey:
    | 'providers.fields.host'
    | 'providers.fields.port'
    | 'providers.fields.tls'
    | 'providers.fields.username'
    | 'providers.fields.password'
    | 'providers.fields.mailbox'
    | 'providers.fields.apiKey'
    | 'providers.fields.apiToken'
    | 'providers.fields.accountId'
    | 'providers.fields.transport'
    | 'providers.fields.webhookSecret'
    | 'providers.fields.region'
    | 'providers.fields.accessKeyId'
    | 'providers.fields.secretAccessKey'
    | 'providers.fields.sessionToken'
    | 'providers.fields.topicArn'
    | 'providers.fields.bucket'
    | 'providers.fields.objectPrefix'
    | 'providers.fields.configurationSet'
    | 'providers.fields.format'
  required?: boolean
  secret?: boolean
  placeholder?: string
  options?: readonly { value: string; labelKey: string }[]
}

export type GuideKey =
  | 'cloudflareInbound'
  | 'cloudflareOutbound'
  | 'resendInbound'
  | 'resendOutbound'
  | 'sesInbound'
  | 'sesOutbound'
  | 'imap'
  | 'pop3'
  | 'smtp'
  | 'aiEmbedding'
  | 'aiReranker'

export const VERIFIED_VENDOR_LINKS: Record<GuideKey, { dashboardUrl?: string; docsUrl?: string }> = {
  cloudflareInbound: {
    dashboardUrl: 'https://dash.cloudflare.com/',
    docsUrl: 'https://developers.cloudflare.com/email-service/get-started/route-emails/',
  },
  cloudflareOutbound: {
    dashboardUrl: 'https://dash.cloudflare.com/',
    docsUrl: 'https://developers.cloudflare.com/email-service/get-started/send-emails/',
  },
  resendInbound: {
    dashboardUrl: 'https://resend.com/emails',
    docsUrl: 'https://resend.com/docs/api-reference/emails/retrieve-received-email',
  },
  resendOutbound: {
    dashboardUrl: 'https://resend.com/domains',
    docsUrl: 'https://resend.com/docs/api-reference/emails/send-email',
  },
  sesInbound: {
    dashboardUrl: 'https://console.aws.amazon.com/ses/',
    docsUrl: 'https://github.com/Nyrest/OpenAgentInbox/tree/master/integrations/aws-ses-inbound',
  },
  sesOutbound: {
    dashboardUrl: 'https://console.aws.amazon.com/ses/',
    docsUrl: 'https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html',
  },
  imap: {
    docsUrl: 'https://www.rfc-editor.org/rfc/rfc9051',
  },
  pop3: {
    docsUrl: 'https://www.rfc-editor.org/rfc/rfc1939',
  },
  smtp: {
    docsUrl: 'https://www.rfc-editor.org/rfc/rfc5321#section-6.1',
  },
  aiEmbedding: {},
  aiReranker: {},
}

const TLS_OPTIONS = [
  { value: 'implicit', labelKey: 'providers.fields.tlsImplicit' },
  { value: 'starttls', labelKey: 'providers.fields.tlsStarttls' },
] as const

export const INBOUND_DRIVER_FIELDS: Record<string, ProviderFieldSpec[]> = {
  cloudflare: [
    { key: 'webhookSecret', labelKey: 'providers.fields.webhookSecret', required: true, secret: true, placeholder: 'whsec_...' },
  ],
  resend: [
    { key: 'apiKey', labelKey: 'providers.fields.apiKey', required: true, secret: true, placeholder: 're_...' },
    { key: 'webhookSecret', labelKey: 'providers.fields.webhookSecret', required: true, secret: true, placeholder: 'whsec_...' },
  ],
  ses: [
    { key: 'region', labelKey: 'providers.fields.region', required: true, placeholder: 'us-east-1' },
    { key: 'topicArn', labelKey: 'providers.fields.topicArn', required: true, placeholder: 'arn:aws:sns:us-east-1:123456789012:ses-inbound' },
    { key: 'accessKeyId', labelKey: 'providers.fields.accessKeyId', required: true, secret: true },
    { key: 'secretAccessKey', labelKey: 'providers.fields.secretAccessKey', required: true, secret: true },
    { key: 'bucket', labelKey: 'providers.fields.bucket', placeholder: 'my-ses-mail-bucket' },
    { key: 'objectPrefix', labelKey: 'providers.fields.objectPrefix', placeholder: 'inbound/' },
  ],
  imap: [
    { key: 'host', labelKey: 'providers.fields.host', required: true, placeholder: 'imap.example.com' },
    { key: 'port', labelKey: 'providers.fields.port', required: true, placeholder: '993' },
    { key: 'tls', labelKey: 'providers.fields.tls', required: true, options: TLS_OPTIONS },
    { key: 'username', labelKey: 'providers.fields.username', required: true },
    { key: 'password', labelKey: 'providers.fields.password', required: true, secret: true },
    { key: 'mailbox', labelKey: 'providers.fields.mailbox', placeholder: 'INBOX' },
  ],
  pop3: [
    { key: 'host', labelKey: 'providers.fields.host', required: true, placeholder: 'pop.example.com' },
    { key: 'port', labelKey: 'providers.fields.port', required: true, placeholder: '995' },
    { key: 'tls', labelKey: 'providers.fields.tls', required: true, options: TLS_OPTIONS },
    { key: 'username', labelKey: 'providers.fields.username', required: true },
    { key: 'password', labelKey: 'providers.fields.password', required: true, secret: true },
  ],
}

export const OUTBOUND_DRIVER_FIELDS: Record<string, ProviderFieldSpec[]> = {
  cloudflare: [
    { key: 'accountId', labelKey: 'providers.fields.accountId', required: true },
    { key: 'apiToken', labelKey: 'providers.fields.apiToken', required: true, secret: true },
    {
      key: 'transport',
      labelKey: 'providers.fields.transport',
      options: [
        { value: 'rest', labelKey: 'providers.fields.transportRest' },
        { value: 'smtp', labelKey: 'providers.fields.transportSmtp' },
      ],
    },
  ],
  resend: [
    { key: 'apiKey', labelKey: 'providers.fields.apiKey', required: true, secret: true, placeholder: 're_...' },
    { key: 'webhookSecret', labelKey: 'providers.fields.webhookSecret', secret: true, placeholder: 'whsec_...' },
  ],
  ses: [
    { key: 'region', labelKey: 'providers.fields.region', required: true, placeholder: 'us-east-1' },
    { key: 'accessKeyId', labelKey: 'providers.fields.accessKeyId', required: true, secret: true },
    { key: 'secretAccessKey', labelKey: 'providers.fields.secretAccessKey', required: true, secret: true },
    { key: 'configurationSet', labelKey: 'providers.fields.configurationSet', placeholder: 'transactional' },
    { key: 'topicArn', labelKey: 'providers.fields.topicArn', placeholder: 'arn:aws:sns:us-east-1:123456789012:ses-events' },
    {
      key: 'format',
      labelKey: 'providers.fields.format',
      options: [
        { value: 'raw', labelKey: 'providers.fields.formatRaw' },
        { value: 'formatted', labelKey: 'providers.fields.formatFormatted' },
      ],
    },
  ],
  smtp: [
    { key: 'host', labelKey: 'providers.fields.host', required: true, placeholder: 'smtp.example.com' },
    { key: 'port', labelKey: 'providers.fields.port', required: true, placeholder: '587' },
    { key: 'tls', labelKey: 'providers.fields.tls', required: true, options: TLS_OPTIONS },
    { key: 'username', labelKey: 'providers.fields.username' },
    { key: 'password', labelKey: 'providers.fields.password', secret: true },
  ],
}

export function guideKeyFor(direction: 'inbound' | 'outbound', driver: string): GuideKey {
  if (direction === 'inbound') {
    if (driver === 'cloudflare') return 'cloudflareInbound'
    if (driver === 'resend') return 'resendInbound'
    if (driver === 'ses') return 'sesInbound'
    if (driver === 'pop3') return 'pop3'
    return 'imap'
  }
  if (driver === 'cloudflare') return 'cloudflareOutbound'
  if (driver === 'resend') return 'resendOutbound'
  if (driver === 'ses') return 'sesOutbound'
  return 'smtp'
}
