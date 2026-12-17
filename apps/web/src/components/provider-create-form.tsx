import { MAIL_PROVIDER_FIELD_GROUPS } from '@openagentinbox/shared'
import { Sparkles } from 'lucide-react'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ProviderFields } from '@/components/provider-fields'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { DialogBody, DialogFooter } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/toast'
import type { MailProviderDriver } from '@/lib/vendor-guides'
import { createProviderConnection, testProviderConnection } from '@/server/providers.functions'

type TestResult = Awaited<ReturnType<typeof testProviderConnection>>

export const TEST_STATUS = {
  passed: { label: 'providers.testPassed', alert: 'success', toast: 'success' },
  failed: { label: 'providers.testFailed', alert: 'destructive', toast: 'error' },
  unavailable: { label: 'providers.testUnavailable', alert: 'warning', toast: 'default' },
} as const

const CAPABILITY_FAILURE_LABEL = {
  receive: 'providers.testReceiveFailed',
  send: 'providers.testSendFailed',
} as const

export function providerTestLabels(result: TestResult) {
  if (result.status === 'failed' && result.failed.length) {
    return result.failed.map((capability) => CAPABILITY_FAILURE_LABEL[capability])
  }
  return [TEST_STATUS[result.status].label]
}

export function ProviderTestResult({ result }: { result: TestResult | null }) {
  const { t } = useTranslation()
  if (!result) return null
  return (
    <Alert variant={TEST_STATUS[result.status].alert} role="status">
      <AlertDescription>
        {providerTestLabels(result).map((label) => <p key={label}>{t(label)}</p>)}
      </AlertDescription>
    </Alert>
  )
}

export function ProviderCreateForm({
  organizationId, driver, onCreated, onCancel, guide,
}: {
  organizationId: string
  driver: Exclude<MailProviderDriver, 'cloudflare'>
  onCreated: (provider: Awaited<ReturnType<typeof createProviderConnection>>) => void | Promise<void>
  onCancel: () => void
  guide?: ReactNode
}) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const id = useId()
  const [name, setName] = useState<string>(() => t(`providers.drivers.${driver}`))
  const [fields, setFields] = useState<Record<string, string>>({})
  const [pending, setPending] = useState<'test' | 'save' | null>(null)
  const busy = pending !== null
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  function cleanFields() {
    const values: Record<string, string> = {}
    for (const group of MAIL_PROVIDER_FIELD_GROUPS[driver]) {
      for (const { key } of group.fields) {
        const value = fields[key]?.trim()
        if (value) values[key] = value
      }
    }
    return values
  }

  async function test() {
    setPending('test')
    setTestResult(null)
    try {
      const result = await testProviderConnection({
        data: { organizationId, configuration: { driver, fields: cleanFields() } },
      })
      setTestResult(result)
    } catch {
      setTestResult({ status: 'failed', failed: [] })
    } finally {
      setPending(null)
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!name.trim() || busy) return
    setPending('save')
    try {
      const provider = await createProviderConnection({
        data: { organizationId, connection: { driver, name: name.trim(), fields: cleanFields() } },
      })
      await onCreated(provider)
      notify(t('common.savedSuccessfully'), 'success')
    } catch (error) {
      notify(error instanceof Error ? error.message : t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
    }
  }

  return (
    <form onSubmit={save} className="flex flex-col min-h-0 flex-1">
      <DialogBody>
        <div className="space-y-3.5 rounded-xl border border-border/80 bg-muted/35 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold">{t('providers.configureCredentials')}</span>
            {guide}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={id}>{t('providers.connectionName')}</Label>
            <Input
              id={id}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('providers.connectionNamePlaceholder')}
              disabled={busy}
              required
              maxLength={120}
            />
          </div>
          <ProviderFields
            driver={driver}
            values={fields}
            onChange={(key, value) => {
              setFields((current) => ({ ...current, [key]: value }))
              setTestResult(null)
            }}
            idPrefix={id}
            disabled={busy}
            twoColumns
          />
          <ProviderTestResult result={testResult} />
        </div>
      </DialogBody>
      <DialogFooter className="border-t border-border/70 bg-muted/35 px-6 py-3.5">
        <div className="flex flex-wrap items-center justify-between w-full gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void test()} loading={pending === 'test'} disabled={busy}>
            <Sparkles className="size-3.5 text-primary" />
            <span>{t('providers.testConnection')}</span>
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" loading={pending === 'save'} disabled={busy}>
              {t('common.save')}
            </Button>
          </div>
        </div>
      </DialogFooter>
    </form>
  )
}
