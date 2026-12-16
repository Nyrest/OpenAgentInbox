import { formatDate, SUPPORTED_LOCALES, type Locale } from '@openagentinbox/i18n'
import type { Theme } from '@openagentinbox/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, redirect, useNavigate } from '@tanstack/react-router'
import {
  Check, Copy, Fingerprint, Globe, Image as ImageIcon, KeyRound, Languages, Monitor,
  Moon, Palette, Settings, ShieldCheck, Sun, Trash2,
} from 'lucide-react'
import { RadioGroup } from 'radix-ui'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { StatusPulse, TintedIcon } from '@/components/brand-icons'
import { ChangePasswordCard } from '@/components/change-password-card'
import { PageHeader } from '@/components/page-header'
import { SettingsPending } from '@/components/page-pending'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { authClient } from '@/lib/auth-client'
import { ACCENT_PRESETS, usePreferences, type AccentColor } from '@/lib/preferences'
import { securityOptions } from '@/lib/queries/settings'
import { sessionQueryOptions } from '@/lib/queries/session'
import { cn } from '@/lib/utils'
import { useWorkspace } from '@/lib/workspace'

const settingsTabSchema = z.enum(['preferences', 'security', 'workspace', 'ai', 'system'])

export const Route = createFileRoute('/_app/settings')({
  validateSearch: z.object({ tab: settingsTabSchema.optional() }),
  beforeLoad: ({ search }) => {
    if (search.tab === 'workspace') throw redirect({ to: '/workspace', replace: true })
    if (search.tab === 'ai') throw redirect({ to: '/admin', search: { tab: 'ai' }, replace: true })
    if (search.tab === 'system') throw redirect({ to: '/admin', replace: true })
  },
  pendingComponent: SettingsPending,
  component: SettingsPage,
})

const COMMON_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Madrid',
  'Asia/Shanghai',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Australia/Sydney',
] as const

const ACCENT_SWATCHES: Record<AccentColor, string> = {
  indigo: 'oklch(0.55 0.22 266)',
  blue: 'oklch(0.56 0.21 250)',
  violet: 'oklch(0.56 0.23 292)',
  emerald: 'oklch(0.56 0.165 160)',
  rose: 'oklch(0.58 0.22 14)',
  amber: 'oklch(0.65 0.175 55)',
}

function extractTotpSecret(uri: string): string {
  try {
    return new URL(uri).searchParams.get('secret') ?? ''
  } catch {
    return ''
  }
}

function SettingsPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const activeTab = Route.useSearch().tab === 'security' ? 'security' : 'preferences'
  const {
    locale,
    theme,
    accent,
    timezone,
    loadRemoteImages,
    setLocale,
    setTheme,
    setAccent,
    setTimezone,
    setLoadRemoteImages,
  } = usePreferences()
  const { user } = useWorkspace()
  const queryClient = useQueryClient()

  // Security: Two-Factor Authentication & Passkeys (always available)
  const [twoFactorEnabled, setTwoFactorEnabled] = useState(Boolean(user.twoFactorEnabled))
  const [twoFactorPassword, setTwoFactorPassword] = useState('')
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [totpSetup, setTotpSetup] = useState<{ totpURI: string; secret: string; backupCodes: string[] } | null>(null)
  const [backupCodesNotice, setBackupCodesNotice] = useState<string[] | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const securityBusy = pending !== null
  const [passkeyName, setPasskeyName] = useState('')

  useEffect(() => {
    setTwoFactorEnabled(Boolean(user.twoFactorEnabled))
  }, [user.twoFactorEnabled])

  const securityQuery = useQuery({ ...securityOptions, enabled: activeTab === 'security' })

  function updateTwoFactor(enabled: boolean) {
    setTwoFactorEnabled(enabled)
    queryClient.setQueryData(sessionQueryOptions.queryKey, snapshot => {
      if (!snapshot?.session) return snapshot
      const { session } = snapshot
      return { ...snapshot, session: { ...session, user: { ...session.user, twoFactorEnabled: enabled } } }
    })
  }

  async function copySecurityText(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      notify(t('common.copied'), 'success')
    } catch {
      notify(t('common.unexpectedError'), 'error')
    }
  }

  async function handleStartTwoFactor(event: FormEvent) {
    event.preventDefault()
    if (!twoFactorPassword) return
    setPending('enable')
    try {
      const res = await authClient.twoFactor.enable({ password: twoFactorPassword })
      if (res.error || !res.data || !('totpURI' in res.data)) {
        notify(res.error?.message || t('common.unexpectedError'), 'error')
        return
      }
      setTotpSetup({
        totpURI: res.data.totpURI,
        secret: extractTotpSecret(res.data.totpURI),
        backupCodes: res.data.backupCodes ?? [],
      })
      setTwoFactorPassword('')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
    }
  }

  async function handleVerifyTwoFactor(event: FormEvent) {
    event.preventDefault()
    if (!twoFactorCode.trim()) return
    setPending('verify')
    try {
      const res = await authClient.twoFactor.verifyTotp({ code: twoFactorCode.trim() })
      if (res.error) {
        notify(res.error.message || t('common.unexpectedError'), 'error')
        return
      }
      updateTwoFactor(true)
      setBackupCodesNotice(totpSetup?.backupCodes ?? null)
      setTotpSetup(null)
      setTwoFactorCode('')
      notify(t('settings.twoFactorEnabledToast'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
    }
  }

  async function handleDisableTwoFactor(event: FormEvent) {
    event.preventDefault()
    if (!twoFactorPassword) return
    setPending('disable')
    try {
      const res = await authClient.twoFactor.disable({ password: twoFactorPassword })
      if (res.error) {
        notify(res.error.message || t('common.unexpectedError'), 'error')
        return
      }
      updateTwoFactor(false)
      setBackupCodesNotice(null)
      setTwoFactorPassword('')
      notify(t('settings.twoFactorDisabledToast'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
    }
  }

  async function handleAddPasskey(event: FormEvent) {
    event.preventDefault()
    setPending('add')
    try {
      const res = await authClient.passkey.addPasskey(
        passkeyName.trim() ? { name: passkeyName.trim() } : undefined,
      )
      if (res?.error) {
        notify(res.error.message || t('common.unexpectedError'), 'error')
        return
      }
      setPasskeyName('')
      void queryClient.invalidateQueries({ queryKey: securityOptions.queryKey })
      notify(t('settings.passkeyAdded'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
    }
  }

  async function handleDeletePasskey(id: string) {
    setPending(id)
    try {
      const res = await authClient.passkey.deletePasskey({ id })
      if (res?.error) {
        notify(res.error.message || t('common.unexpectedError'), 'error')
        return
      }
      void queryClient.invalidateQueries({ queryKey: securityOptions.queryKey })
      notify(t('settings.passkeyDeleted'), 'success')
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setPending(null)
    }
  }

  return (
    <div className="workspace-page max-w-6xl" data-route="settings">
      <PageHeader icon={Settings} title={t('settings.title')} description={t('settings.subtitle')} />
      <Tabs value={activeTab} onValueChange={tab => void navigate({
        to: '/settings', resetScroll: false, search: tab === 'security' ? { tab } : {}, replace: true,
      })}>
        <TabsList aria-label={t('settings.title')}>
          <TabsTrigger value="preferences"><Palette className="size-4" />{t('settings.tabs.preferences')}</TabsTrigger>
          <TabsTrigger value="security" prefetch={() => queryClient.prefetchQuery(securityOptions)}><ShieldCheck className="size-4" />{t('settings.tabs.security')}</TabsTrigger>
        </TabsList>
        <TabsContent value="preferences">
          <Card>
            <CardHeader className="pb-4 border-b border-border/70">
              <div className="flex items-start gap-3">
                <TintedIcon icon={Palette} tone="primary" />
                <div>
                  <CardTitle>{t('settings.preferencesTitle')}</CardTitle>
                  <CardDescription>{t('settings.preferencesSubtitle')}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="p-0 divide-y divide-border/70">
              {/* Compact Theme Mode Row */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-6 py-4">
                <div className="space-y-0.5 min-w-0">
                  <Label className="text-sm font-medium">{t('settings.themeLabel')}</Label>
                  <p className="text-xs text-muted-foreground">{t('settings.themeHint')}</p>
                </div>
                <RadioGroup.Root
                  aria-label={t('settings.themeLabel')}
                  value={theme}
                  onValueChange={(value) => setTheme(value as Theme)}
                  orientation="horizontal"
                  className="inline-flex items-center rounded-xl border border-border/70 bg-muted/80 p-1 gap-0.5 shrink-0 w-fit"
                >
                  {(['light', 'dark', 'system'] as Theme[]).map((mode) => {
                    const active = theme === mode
                    const ModeIcon = mode === 'light' ? Sun : mode === 'dark' ? Moon : Monitor
                    return (
                      <RadioGroup.Item
                        key={mode}
                        value={mode}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                          active
                            ? 'bg-card text-foreground ring-1 ring-border/75 font-semibold'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        <ModeIcon className="size-3.5" />
                        <span>{t(`theme.${mode}`)}</span>
                      </RadioGroup.Item>
                    )
                  })}
                </RadioGroup.Root>
              </div>

              {/* Personalized Accent Color Row */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-6 py-4">
                <div className="space-y-0.5 min-w-0">
                  <Label className="text-sm font-medium">{t('settings.accentLabel')}</Label>
                  <p className="text-xs text-muted-foreground">{t('settings.accentHint')}</p>
                </div>
                <RadioGroup.Root
                  aria-label={t('settings.accentLabel')}
                  value={accent}
                  onValueChange={(value) => setAccent(value as AccentColor)}
                  orientation="horizontal"
                  className="flex flex-wrap items-center gap-2.5 shrink-0"
                >
                  {ACCENT_PRESETS.map((preset) => {
                    const active = accent === preset
                    const label = t(`settings.accents.${preset}`)
                    return (
                      <Tooltip key={preset}>
                        <TooltipTrigger asChild>
                          <RadioGroup.Item
                            value={preset}
                            aria-label={label}
                            style={{ backgroundColor: ACCENT_SWATCHES[preset] }}
                            className={cn(
                              'relative inline-flex size-7 items-center justify-center rounded-full transition-transform duration-150 cursor-pointer hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card',
                              active && 'ring-2 ring-offset-2 ring-offset-card ring-primary scale-105',
                            )}
                          >
                            {active && <Check className="size-3.5 text-white stroke-[2.75]" />}
                          </RadioGroup.Item>
                        </TooltipTrigger>
                        <TooltipContent>{label}</TooltipContent>
                      </Tooltip>
                    )
                  })}
                </RadioGroup.Root>
              </div>

              {/* Compact Language Select Row */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-6 py-4">
                <div className="space-y-0.5 min-w-0">
                  <Label htmlFor="pref-language" className="text-sm font-medium inline-flex items-center gap-1.5">
                    <Languages className="size-3.5 text-muted-foreground" />
                    <span>{t('settings.languageLabel')}</span>
                  </Label>
                  <p className="text-xs text-muted-foreground">{t('settings.languageHint')}</p>
                </div>
                <Select value={locale} onValueChange={(v) => setLocale(v as Locale)}>
                  <SelectTrigger id="pref-language" className="w-full sm:w-52 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SUPPORTED_LOCALES.map((code) => (
                      <SelectItem key={code} value={code}>
                        {t(`locales.${code}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Compact Timezone Select Row */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between px-6 py-4">
                <div className="space-y-0.5 min-w-0">
                  <Label htmlFor="pref-timezone" className="text-sm font-medium inline-flex items-center gap-1.5">
                    <Globe className="size-3.5 text-muted-foreground" />
                    <span>{t('settings.timezoneLabel')}</span>
                  </Label>
                  <p className="text-xs text-muted-foreground">{t('settings.timezoneHint')}</p>
                </div>
                <Select value={timezone} onValueChange={(v) => setTimezone(v)}>
                  <SelectTrigger id="pref-timezone" className="w-full sm:w-60 shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[...new Set([timezone, ...COMMON_TIMEZONES])].map((tz) => (
                      <SelectItem key={tz} value={tz}>
                        {tz}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* External Images Privacy Toggle */}
              <div className="flex items-start justify-between gap-4 px-6 py-4">
                <div className="min-w-0 space-y-0.5">
                  <Label htmlFor="pref-remote-images" className="text-sm font-medium inline-flex items-center gap-1.5">
                    <ImageIcon className="size-3.5 text-muted-foreground" />
                    <span>{t('settings.remoteImagesLabel')}</span>
                  </Label>
                  <p id="pref-remote-images-hint" className="text-xs text-muted-foreground">
                    {t('settings.remoteImagesHint')}
                  </p>
                </div>
                <Switch
                  id="pref-remote-images"
                  aria-describedby="pref-remote-images-hint"
                  checked={loadRemoteImages}
                  onCheckedChange={setLoadRemoteImages}
                  className="mt-0.5 shrink-0"
                />
              </div>
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="security" className="space-y-5" loading={securityQuery.isPending} failed={securityQuery.isLoadingError}>
          <ChangePasswordCard hasPassword={Boolean(securityQuery.data?.hasPassword)} />
          {/* Two-Factor Authentication */}
          <Card>
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-4 border-b border-border/70">
              <div className="flex items-start gap-3">
                <TintedIcon icon={ShieldCheck} tone="primary" />
                <div>
                  <CardTitle>{t('settings.twoFactorTitle')}</CardTitle>
                  <CardDescription>{t('settings.twoFactorSubtitle')}</CardDescription>
                </div>
              </div>
              <StatusPulse
                tone={twoFactorEnabled ? 'healthy' : 'neutral'}
                label={twoFactorEnabled ? t('common.enabled') : t('common.disabled')}
              />
            </CardHeader>
            <CardContent className="pt-5 space-y-4">
              {!twoFactorEnabled && !totpSetup && (
                <form onSubmit={handleStartTwoFactor} className="flex flex-col sm:flex-row gap-2 max-w-md">
                  <Input
                    type="password"
                    value={twoFactorPassword}
                    onChange={(e) => setTwoFactorPassword(e.target.value)}
                    placeholder={t('settings.twoFactorPasswordPlaceholder')}
                    aria-label={t('settings.twoFactorPasswordPlaceholder')}
                    autoComplete="current-password"
                    required
                  />
                  <Button type="submit" size="sm" loading={pending === 'enable'} disabled={securityBusy || !twoFactorPassword} className="shrink-0">
                    {t('settings.enableTwoFactor')}
                  </Button>
                </form>
              )}

              {totpSetup && (
                <div className="space-y-4 max-w-xl">
                  <p className="text-xs text-muted-foreground">{t('settings.twoFactorSetupHint')}</p>

                  {totpSetup.secret && (
                    <div className="space-y-1.5">
                      <Label className="text-xs">{t('settings.twoFactorSecret')}</Label>
                      <div className="flex items-center gap-2">
                        <code className="flex-1 rounded-xl border border-border/80 bg-muted/40 px-3 py-2 font-mono text-xs break-all select-all">
                          {totpSetup.secret}
                        </code>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon-sm"
                          onClick={() => void copySecurityText(totpSetup.secret)}
                          aria-label={t('common.copy')}
                        >
                          <Copy className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <Label className="text-xs">{t('settings.twoFactorUri')}</Label>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 rounded-xl border border-border/80 bg-muted/40 px-3 py-2 font-mono text-[11px] break-all select-all">
                        {totpSetup.totpURI}
                      </code>
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        onClick={() => void copySecurityText(totpSetup.totpURI)}
                        aria-label={t('common.copy')}
                      >
                        <Copy className="size-3.5" />
                      </Button>
                    </div>
                  </div>

                  <form onSubmit={handleVerifyTwoFactor} className="flex flex-col sm:flex-row gap-2 pt-1">
                    <Input
                      value={twoFactorCode}
                      onChange={(e) => setTwoFactorCode(e.target.value)}
                      placeholder={t('settings.twoFactorVerifyCode')}
                      aria-label={t('settings.twoFactorVerifyCode')}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={8}
                      className="sm:w-48 font-mono tracking-widest"
                      required
                    />
                    <Button type="submit" size="sm" loading={pending === 'verify'} disabled={securityBusy || !twoFactorCode.trim()}>
                      {t('settings.verifyTwoFactor')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setTotpSetup(null)
                        setTwoFactorCode('')
                      }}
                    >
                      {t('common.cancel')}
                    </Button>
                  </form>
                </div>
              )}

              {twoFactorEnabled && (
                <div className="space-y-4">
                  {backupCodesNotice && backupCodesNotice.length > 0 && (
                    <div className="rounded-xl border border-border/80 bg-muted/35 p-4 space-y-2.5 max-w-xl">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-semibold">{t('settings.twoFactorBackupCodes')}</p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => void copySecurityText(backupCodesNotice.join('\n'))}
                        >
                          <Copy className="size-3.5" />
                          <span>{t('common.copy')}</span>
                        </Button>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 font-mono text-xs">
                        {backupCodesNotice.map((code) => (
                          <span key={code} className="rounded-lg border border-border/60 bg-background px-2.5 py-1 text-center">
                            {code}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <form onSubmit={handleDisableTwoFactor} className="flex flex-col sm:flex-row gap-2 max-w-md">
                    <Input
                      type="password"
                      value={twoFactorPassword}
                      onChange={(e) => setTwoFactorPassword(e.target.value)}
                      placeholder={t('settings.twoFactorPasswordPlaceholder')}
                      aria-label={t('settings.twoFactorPasswordPlaceholder')}
                      autoComplete="current-password"
                      required
                    />
                    <Button
                      type="submit"
                      variant="outline"
                      size="sm"
                      loading={pending === 'disable'} disabled={securityBusy || !twoFactorPassword}
                      className="shrink-0 text-destructive hover:text-destructive hover:bg-destructive-soft"
                    >
                      {t('settings.disableTwoFactor')}
                    </Button>
                  </form>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Passkeys */}
          <Card>
            <CardHeader className="pb-4 border-b border-border/70">
              <div className="flex items-start gap-3">
                <TintedIcon icon={Fingerprint} tone="neutral" />
                <div>
                  <CardTitle>{t('settings.managePasskeys')}</CardTitle>
                  <CardDescription>{t('settings.passkeysSubtitle')}</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="pt-5 space-y-4">
              <form onSubmit={handleAddPasskey} className="flex max-w-xl flex-wrap items-end gap-2">
                <Label className="flex min-w-0 flex-[1_1_21rem] flex-col items-stretch gap-1.5 text-sm">
                  <span>{t('settings.passkeyNamePlaceholder')}</span>
                  <Input
                    value={passkeyName}
                    onChange={(e) => setPasskeyName(e.target.value)}
                  />
                </Label>
                <Button type="submit" variant="outline" size="sm" loading={pending === 'add'} disabled={securityBusy} className="shrink-0">
                  <KeyRound className="size-3.5" />
                  <span>{t('settings.addPasskey')}</span>
                </Button>
              </form>

              {(securityQuery.data?.passkeys.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground">{t('settings.noPasskeys')}</p>
              ) : (
                <div className="divide-y divide-border/70 rounded-xl border border-border/80 overflow-hidden">
                  {(securityQuery.data?.passkeys ?? []).map((pk) => (
                    <div key={pk.id} className="flex items-center justify-between gap-3 px-4 py-3 text-xs">
                      <div className="flex items-center gap-3 min-w-0">
                        <TintedIcon icon={KeyRound} tone="neutral" size="sm" />
                        <div className="min-w-0">
                          <p className="text-sm font-medium truncate">{pk.name || t('settings.unnamedPasskey')}</p>
                          <p className="text-2xs text-muted-foreground tabular-nums">
                            {formatDate(new Date(pk.createdAt), locale, timezone)}
                          </p>
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="hover:bg-destructive-soft"
                        loading={pending === pk.id} disabled={securityBusy}
                        aria-label={t('common.delete')}
                        onClick={() => void handleDeletePasskey(pk.id)}
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}
