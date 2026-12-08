import { MAIL_PROVIDER_FIELD_GROUPS, type MailProviderDriver, type ProviderFieldGroup } from '@openagentinbox/shared'
import { Wand2 } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyButton } from './copy-button'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { cn } from '@/lib/utils'
import { choiceLabels, fieldLabel, fieldPlaceholders } from '@/lib/vendor-guides'

function ProviderFieldSection({ driver, group, children }: {
  driver: MailProviderDriver
  group: ProviderFieldGroup
  children: ReactNode
}) {
  const { t } = useTranslation()
  const caption = driver === 'resend' && group !== 'sending'
    ? t(`providers.fieldGroups.${group}.resendCaption`)
    : t(`providers.fieldGroups.${group}.caption`)

  return (
    <fieldset className="min-w-0 space-y-3.5">
      <legend className="text-sm font-semibold">{t(`providers.fieldGroups.${group}.title`)}</legend>
      <p className="text-xs text-muted-foreground">{caption}</p>
      {children}
    </fieldset>
  )
}

export function ProviderFields({
  driver, values, onChange, idPrefix, disabled, configuredSecretFields = [], twoColumns,
}: {
  driver: MailProviderDriver
  values: Record<string, string>
  onChange: (key: string, value: string) => void
  idPrefix: string
  disabled?: boolean
  configuredSecretFields?: readonly string[]
  twoColumns?: boolean
}) {
  const { t } = useTranslation()
  const [showGeneratedSecret, setShowGeneratedSecret] = useState(false)
  const groups = MAIL_PROVIDER_FIELD_GROUPS[driver]

  function generateWebhookSecret() {
    const bytes = crypto.getRandomValues(new Uint8Array(24))
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    onChange('webhookSecret', `whsec_${hex}`)
    setShowGeneratedSecret(true)
  }

  function renderGroup(group: (typeof groups)[number]) {
    return (
      <ProviderFieldSection key={group.key} driver={driver} group={group.key}>
        <div className={cn('grid gap-3.5', twoColumns && 'sm:grid-cols-2')}>
          {group.fields.map((spec) => {
            const id = `${idPrefix}-${spec.key}`
            const hasSavedSecret = configuredSecretFields.includes(spec.key)
            const canGenerate = driver === 'cloudflare' && spec.key === 'webhookSecret'
            const reveal = canGenerate && showGeneratedSecret
            const value = values[spec.key] ?? ''
            const wide = spec.secret || spec.key.endsWith('TopicArn')
            return (
              <div key={spec.key} className={cn('min-w-0 space-y-1.5', twoColumns && wide && 'sm:col-span-2')}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor={id}>{t(fieldLabel(spec.key))}</Label>
                  {hasSavedSecret ? (
                    <Badge variant="success">{t('common.configured')}</Badge>
                  ) : null}
                  {canGenerate && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-2xs text-primary"
                      disabled={disabled}
                      onClick={generateWebhookSecret}
                    >
                      <Wand2 className="size-3" />
                      {t('providers.generateSecret')}
                    </Button>
                  )}
                </div>
                {spec.choices ? (
                  <Select
                    value={value || spec.choices[0]}
                    onValueChange={(next) => onChange(spec.key, next)}
                    disabled={disabled}
                  >
                    <SelectTrigger id={id}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {spec.choices.map((option) => (
                        <SelectItem key={option} value={option}>{t(choiceLabels[option])}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <Input
                      id={id}
                      type={spec.secret && !reveal ? 'password' : 'text'}
                      value={value}
                      onChange={(event) => onChange(spec.key, event.target.value)}
                      disabled={disabled}
                      placeholder={hasSavedSecret ? t('common.leaveBlankToKeep') : fieldPlaceholders[spec.key]}
                      className={reveal ? 'font-mono text-xs' : undefined}
                    />
                    {canGenerate && value && <CopyButton value={value} size="icon-sm" />}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </ProviderFieldSection>
    )
  }

  return (
    <div className="space-y-4">
      {groups.filter(({ key }) => key === 'account').map(renderGroup)}
      <details className="rounded-xl border border-border/80 bg-card p-4">
        <summary className="cursor-pointer text-sm font-semibold">{t('providers.advancedSettings')}</summary>
        <div className="mt-3 space-y-4">
          {groups.filter(({ key }) => key !== 'account').map(renderGroup)}
        </div>
      </details>
    </div>
  )
}
