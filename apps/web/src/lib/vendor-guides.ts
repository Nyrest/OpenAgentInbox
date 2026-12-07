import type { MailProviderDriver, MAIL_PROVIDER_FIELD_GROUPS } from '@openagentinbox/shared'

export type { MailProviderDriver } from '@openagentinbox/shared'
type FieldKey = (typeof MAIL_PROVIDER_FIELD_GROUPS)[MailProviderDriver][number]['fields'][number]['key']

export function fieldLabel(key: FieldKey) {
  const label = key === 'inboundTopicArn' || key === 'eventsTopicArn' ? 'topicArn'
    : key === 'inboundBucket' ? 'bucket' : key === 'inboundObjectPrefix' ? 'objectPrefix' : key
  return `providers.fields.${label}` as const
}

export const choiceLabels = {
  rest: 'providers.fields.transportRest', smtp: 'providers.fields.transportSmtp',
  raw: 'providers.fields.formatRaw', formatted: 'providers.fields.formatFormatted',
} as const

export const fieldPlaceholders: Partial<Record<FieldKey, string>> = {
  webhookSecret: 'whsec_...', apiKey: 're_...', region: 'us-east-1',
  inboundTopicArn: 'arn:aws:sns:us-east-1:123456789012:ses-inbound', inboundBucket: 'my-ses-mail-bucket',
  inboundObjectPrefix: 'inbound/', configurationSet: 'transactional', eventsTopicArn: 'arn:aws:sns:us-east-1:123456789012:ses-events',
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
