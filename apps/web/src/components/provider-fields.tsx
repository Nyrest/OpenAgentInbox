import { Lock, Wand2 } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { CopyButton } from './copy-button'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { cn } from '@/lib/utils'
import {
  MAIL_PROVIDER_FIELD_GROUPS, type MailProviderDriver, type ProviderFieldGroup,
} from '@/lib/vendor-guides'

export function ProviderFieldSection({ driver, group, children }: {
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
  driver, values, onChange, idPrefix, disabled, lockedFields = [], configuredSecretFields = [], twoColumns,
}: {
  driver: MailProviderDriver
  values: Record<string, string>
  onChange: (key: string, value: string) => void
  idPrefix: string
  disabled?: boolean
  lockedFields?: readonly string[]
  configuredSecretFields?: readonly string[]
  twoColumns?: boolean
}) {
  const { t } = useTranslation()
  const [showGeneratedSecret, setShowGeneratedSecret] = useState(false)

  function generateWebhookSecret() {
    const bytes = crypto.getRandomValues(new Uint8Array(24))
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
    onChange('webhookSecret', `whsec_${hex}`)
    setShowGeneratedSecret(true)
  }

  return (
    <div className="space-y-4">
      {MAIL_PROVIDER_FIELD_GROUPS[driver].map((group) => (
        <ProviderFieldSection key={group.key} driver={driver} group={group.key}>
          <div className={cn('grid gap-3.5', twoColumns && 'sm:grid-cols-2')}>
            {group.fields.map((spec) => {
              const id = `${idPrefix}-${spec.key}`
              const locked = lockedFields.includes(spec.key)
              const hasSavedSecret = configuredSecretFields.includes(spec.key)
              const canGenerate = driver === 'cloudflare' && spec.key === 'webhookSecret' && !locked
              const reveal = canGenerate && showGeneratedSecret
              const value = values[spec.key] ?? ''
              const wide = spec.secret || spec.key.endsWith('TopicArn')
              return (
                <div key={spec.key} className={cn('min-w-0 space-y-1.5', twoColumns && wide && 'sm:col-span-2')}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Label htmlFor={id}>{t(spec.labelKey)}</Label>
                    {locked ? (
                      <Badge variant="secondary" className="gap-1">
                        <Lock className="size-2.5" />
                        {t('common.lockedByEnv')}
                      </Badge>
                    ) : hasSavedSecret ? (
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
                  {spec.options ? (
                    <Select
                      value={value || spec.options[0]?.value}
                      onValueChange={(next) => onChange(spec.key, next)}
                      disabled={disabled || locked}
                    >
                      <SelectTrigger id={id}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {spec.options.map((option) => (
                          <SelectItem key={option.value} value={option.value}>{t(option.labelKey)}</SelectItem>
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
                        disabled={disabled || locked}
                        placeholder={hasSavedSecret ? t('common.leaveBlankToKeep') : spec.placeholder}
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
      ))}
    </div>
  )
}
