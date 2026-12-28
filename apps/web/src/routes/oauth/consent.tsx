import { createFileRoute } from '@tanstack/react-router'
import { AlertCircle, ArrowLeftRight, Blocks, ShieldCheck } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandLogo, TintedIcon } from '@/components/brand-icons'
import { LanguageSwitcher, ThemeSwitcher } from '@/components/preference-controls'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Skeleton } from '@/components/ui/skeleton'
import { consentPresets, isAccountScope, type ConsentPreset, type ConsentScope } from '@/lib/consent-presets'
import { decideOAuthConsent, getOAuthConsentRequest } from '@/server/oauth.functions'

export const Route = createFileRoute('/oauth/consent')({
  component: OAuthConsentPage,
})

type ConsentDetails = Awaited<ReturnType<typeof getOAuthConsentRequest>>

function OAuthConsentPage() {
  const { t } = useTranslation()
  const [oauthQuery, setOauthQuery] = useState('')
  const [details, setDetails] = useState<ConsentDetails | null>(null)
  const [access, setAccess] = useState<ConsentPreset | 'custom'>('full')
  const [selectedScopes, setSelectedScopes] = useState<ConsentScope[]>([])
  const [loading, setLoading] = useState(true)
  const [decision, setDecision] = useState<boolean | null>(null)
  const submitting = decision !== null
  const [error, setError] = useState<'auth.oauthInvalidRequest' | 'auth.oauthSelectOneScope' | 'common.unexpectedError' | null>(null)
  const presets = details ? consentPresets(details.scopes) : []

  useEffect(() => {
    const query = window.location.search.replace(/^\?/, '')
    setOauthQuery(query)
    if (!query) {
      setError('auth.oauthInvalidRequest')
      setLoading(false)
      return
    }
    void getOAuthConsentRequest({ data: { oauthQuery: query } })
      .then((res) => {
        const options = consentPresets(res.scopes)
        const initial = options.find(({ id }) => id === 'mail') ?? options.at(-1)!
        setDetails(res)
        setAccess(initial.id)
        setSelectedScopes(initial.scopes)
      })
      .catch(() => {
        setError('auth.oauthInvalidRequest')
      })
      .finally(() => setLoading(false))
  }, [])

  function changeAccess(value: string) {
    setError(null)
    // Custom starts from the current selection, so switching to it changes nothing by itself.
    const preset = presets.find(({ id }) => id === value)
    if (preset) setSelectedScopes(preset.scopes)
    setAccess(preset?.id ?? 'custom')
  }

  function toggleScope(scope: ConsentScope) {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    )
  }

  async function submitDecision(accept: boolean) {
    if (accept && selectedScopes.length === 0) {
      setError('auth.oauthSelectOneScope')
      return
    }
    setError(null)
    setDecision(accept)
    try {
      const res = await decideOAuthConsent({
        data: { oauthQuery, accept, ...(accept ? { scopes: selectedScopes } : {}) },
      })
      if (res.url) {
        window.location.assign(res.url)
      }
    } catch {
      setError('common.unexpectedError')
    } finally {
      setDecision(null)
    }
  }

  return (
    <div className="min-h-screen flex flex-col bg-background" data-route="oauth-consent">
      <header className="flex items-center justify-between px-4 sm:px-6 h-14 border-b bg-background">
        <div className="flex items-center gap-2.5 font-semibold text-sm">
          <BrandLogo size="sm" />
          <span>{t('app.name')}</span>
        </div>
        <div className="flex items-center gap-1">
          <LanguageSwitcher />
          <ThemeSwitcher compact />
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <Card className="w-full max-w-lg animate-page-in">
          <CardHeader className="items-center text-center space-y-3">
            <div className="flex items-center justify-center gap-3" aria-hidden="true">
              <TintedIcon icon={Blocks} tone="neutral" size="lg" />
              <ArrowLeftRight className="size-4 text-muted-foreground" />
              <BrandLogo size="lg" />
            </div>
            <div className="space-y-1">
              <CardTitle className="text-lg">{t('auth.oauthConsentTitle')}</CardTitle>
              {details && (
                <CardDescription>
                  {t('auth.oauthConsentSubtitle', { client: details.clientName })}
                </CardDescription>
              )}
            </div>
          </CardHeader>

          <CardContent className="space-y-4">
            {loading && (
              <div className="space-y-2.5">
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="h-12 w-full rounded-lg" />
                <Skeleton className="h-12 w-full rounded-lg" />
              </div>
            )}

            {error && (
              <Alert variant="destructive">
                <AlertCircle className="size-4" />
                <AlertDescription>{t(error)}</AlertDescription>
              </Alert>
            )}

            {details && (
              <>
                <div className="space-y-2">
                  <p id="consent-access" className="eyebrow">{t('auth.oauthAccess.label')}</p>
                  <RadioGroup
                    value={access}
                    onValueChange={changeAccess}
                    disabled={submitting}
                    aria-labelledby="consent-access"
                    className="gap-2"
                  >
                    {[...presets.map(({ id }) => id), 'custom' as const].map((id) => (
                      <label
                        key={id}
                        className={`flex items-start gap-3 rounded-lg border px-3.5 py-3 cursor-pointer transition-colors ${
                          access === id ? 'border-primary/40 bg-accent/60' : 'bg-card hover:bg-muted'
                        }`}
                      >
                        <RadioGroupItem value={id} className="mt-0.5" />
                        <span className="min-w-0 flex-1 space-y-1">
                          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium leading-tight">
                            {t(`auth.oauthAccess.${id}.title`)}
                            {id === 'mail' && <Badge variant="secondary">{t('auth.oauthAccess.recommended')}</Badge>}
                          </span>
                          <span className="block text-xs text-muted-foreground">{t(`auth.oauthAccess.${id}.description`)}</span>
                        </span>
                      </label>
                    ))}
                  </RadioGroup>
                </div>

                {access === 'custom' ? (
                  <div role="group" aria-label={t('auth.oauthRequestedScopes')} className="max-h-72 overflow-y-auto rounded-lg border divide-y">
                    {details.scopes.map((scope) => (
                      <label key={scope} className="flex items-center gap-3 px-3.5 py-2 text-sm cursor-pointer hover:bg-muted">
                        <Checkbox
                          disabled={submitting}
                          checked={selectedScopes.includes(scope)}
                          onCheckedChange={() => toggleScope(scope)}
                        />
                        <span className="min-w-0 flex-1">{t(`auth.scopes.${scope}`, { nsSeparator: false })}</span>
                      </label>
                    ))}
                  </div>
                ) : (
                  details.scopes.some((scope) => isAccountScope(scope) && scope !== 'offline_access') && (
                    <p className="text-xs text-muted-foreground">{t('auth.oauthAccess.account')}</p>
                  )
                )}

                {details.resources.length > 0 && (
                  <p className="text-xs text-muted-foreground break-all">
                    {t('auth.oauthTargetResources')}: <span className="font-mono">{details.resources.join(', ')}</span>
                  </p>
                )}
              </>
            )}
          </CardContent>

          {details && (
            <CardFooter className="justify-end gap-2 border-t pt-4">
              <Button variant="outline" onClick={() => submitDecision(false)} loading={decision === false} disabled={submitting}>
                {t('auth.oauthDeny')}
              </Button>
              <Button onClick={() => submitDecision(true)} loading={decision === true} disabled={submitting}>
                <ShieldCheck className="size-4" />
                <span>{t('auth.oauthApprove')}</span>
              </Button>
            </CardFooter>
          )}
        </Card>
      </main>
    </div>
  )
}
