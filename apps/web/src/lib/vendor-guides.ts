import { providerDriverSchema } from '@openagentinbox/shared'
import type { resources } from '@openagentinbox/i18n'

type FieldLabel = `providers.fields.${keyof typeof resources.en.translation.providers.fields}`
  | 'providerSetup.cloudflare.routingAll' | 'providerSetup.cloudflare.routingAddresses'

type ProviderFieldSpec = {
  key: string
  labelKey: FieldLabel
  secret?: boolean
  placeholder?: string
  options?: readonly { value: string; labelKey: FieldLabel }[]
}

export const MAIL_PROVIDER_DRIVERS = providerDriverSchema.options
export type MailProviderDriver = (typeof MAIL_PROVIDER_DRIVERS)[number]
export type ProviderFieldGroup = 'account' | 'receiving' | 'sending'

export const MAIL_PROVIDER_FIELD_GROUPS: Record<MailProviderDriver, readonly {
  key: ProviderFieldGroup
  fields: readonly ProviderFieldSpec[]
}[]> = {
  cloudflare: [
    { key: 'account', fields: [
      { key: 'accountId', labelKey: 'providers.fields.accountId' },
      { key: 'apiToken', labelKey: 'providers.fields.apiToken', secret: true },
    ] },
    { key: 'receiving', fields: [
      { key: 'webhookSecret', labelKey: 'providers.fields.webhookSecret', secret: true, placeholder: 'whsec_...' },
      { key: 'workerName', labelKey: 'providers.fields.workerName' },
      { key: 'routing', labelKey: 'providers.fields.routing', options: [
        { value: 'all', labelKey: 'providerSetup.cloudflare.routingAll' },
        { value: 'addresses', labelKey: 'providerSetup.cloudflare.routingAddresses' },
      ] },
    ] },
    { key: 'sending', fields: [
      { key: 'transport', labelKey: 'providers.fields.transport', options: [
        { value: 'rest', labelKey: 'providers.fields.transportRest' },
        { value: 'smtp', labelKey: 'providers.fields.transportSmtp' },
      ] },
    ] },
  ],
  resend: [
    { key: 'account', fields: [
      { key: 'apiKey', labelKey: 'providers.fields.apiKey', secret: true, placeholder: 're_...' },
    ] },
    { key: 'receiving', fields: [
      { key: 'webhookSecret', labelKey: 'providers.fields.webhookSecret', secret: true, placeholder: 'whsec_...' },
    ] },
  ],
  ses: [
    { key: 'account', fields: [
      { key: 'region', labelKey: 'providers.fields.region', placeholder: 'us-east-1' },
      { key: 'accessKeyId', labelKey: 'providers.fields.accessKeyId', secret: true },
      { key: 'secretAccessKey', labelKey: 'providers.fields.secretAccessKey', secret: true },
      { key: 'sessionToken', labelKey: 'providers.fields.sessionToken', secret: true },
    ] },
    { key: 'receiving', fields: [
      { key: 'inboundTopicArn', labelKey: 'providers.fields.topicArn', placeholder: 'arn:aws:sns:us-east-1:123456789012:ses-inbound' },
      { key: 'inboundBucket', labelKey: 'providers.fields.bucket', placeholder: 'my-ses-mail-bucket' },
      { key: 'inboundObjectPrefix', labelKey: 'providers.fields.objectPrefix', placeholder: 'inbound/' },
    ] },
    { key: 'sending', fields: [
      { key: 'configurationSet', labelKey: 'providers.fields.configurationSet', placeholder: 'transactional' },
      { key: 'eventsTopicArn', labelKey: 'providers.fields.topicArn', placeholder: 'arn:aws:sns:us-east-1:123456789012:ses-events' },
      { key: 'format', labelKey: 'providers.fields.format', options: [
        { value: 'raw', labelKey: 'providers.fields.formatRaw' },
        { value: 'formatted', labelKey: 'providers.fields.formatFormatted' },
      ] },
    ] },
  ],
}

export type GuideKey = MailProviderDriver | 'aiEmbedding' | 'aiReranker'

export const VERIFIED_VENDOR_LINKS: Record<MailProviderDriver, {
  dashboardUrl: string
  sendingDashboardUrl?: string
  receivingDocsUrl: string
  sendingDocsUrl: string
  workerDeploymentUrl?: string
}> = {
  cloudflare: {
    dashboardUrl: 'https://dash.cloudflare.com/',
    receivingDocsUrl: 'https://developers.cloudflare.com/email-service/get-started/route-emails/',
    sendingDocsUrl: 'https://developers.cloudflare.com/email-service/get-started/send-emails/',
    workerDeploymentUrl: 'https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FNyrest%2FOpenAgentInbox%2Ftree%2Fmaster%2Fintegrations%2Fcloudflare-email-worker',
  },
  resend: {
    dashboardUrl: 'https://resend.com/emails',
    sendingDashboardUrl: 'https://resend.com/domains',
    receivingDocsUrl: 'https://resend.com/docs/api-reference/emails/retrieve-received-email',
    sendingDocsUrl: 'https://resend.com/docs/api-reference/emails/send-email',
  },
  ses: {
    dashboardUrl: 'https://console.aws.amazon.com/ses/',
    receivingDocsUrl: 'https://github.com/Nyrest/OpenAgentInbox/tree/master/integrations/aws-ses-inbound',
    sendingDocsUrl: 'https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html',
  },
}
