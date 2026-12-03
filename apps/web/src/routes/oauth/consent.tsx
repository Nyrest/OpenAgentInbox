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
import { Skeleton } from '@/components/ui/skeleton'
import { decideOAuthConsent, getOAuthConsentRequest } from '@/server/oauth.functions'

export const Route = createFileRoute('/oauth/consent')({
  component: OAuthConsentPage,
})

type ConsentDetails = Awaited<ReturnType<typeof getOAuthConsentRequest>>

function OAuthConsentPage() {
  const { t } = useTranslation()
  const [oauthQuery, setOauthQuery] = useState('')
  const [details, setDetails] = useState<ConsentDetails | null>(null)
  const [selectedScopes, setSelectedScopes] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const query = window.location.search.replace(/^\?/, '')
    setOauthQuery(query)
    if (!query) {
      setError(t('auth.oauthInvalidRequest'))
      setLoading(false)
      return
    }
    void getOAuthConsentRequest({ data: { oauthQuery: query } })
      .then((res) => {
        setDetails(res)
        setSelectedScopes(res.scopes)
      })
      .catch(() => {
        setError(t('auth.oauthInvalidRequest'))
      })
      .finally(() => setLoading(false))
  }, [t])

  function toggleScope(scope: string) {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    )
  }

  async function submitDecision(accept: boolean) {
    if (accept && selectedScopes.length === 0) {
      setError(t('auth.oauthSelectOneScope'))
      return
    }
    setError(null)
    setSubmitting(true)
    try {
      const res = await decideOAuthConsent({
        data: {
          oauthQuery,
          accept,
          ...(accept ? { scopes: selectedScopes as ConsentDetails['scopes'] } : {}),
        },
      })
      if (res.url) {
        window.location.assign(res.url)
      }
    } catch {
      setError(t('common.unexpectedError'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen flex flex-col bg-background bg-surface-glow" data-route="oauth-consent">
      <header className="flex items-center justify-between px-4 sm:px-6 h-14 border-b border-border/60 bg-background/80 backdrop-blur-md">
        <div className="flex items-center gap-2.5 font-bold text-sm tracking-tight">
          <BrandLogo size="sm" />
          <span>{t('app.name')}</span>
        </div>
        <div className="flex items-center gap-1">
          <LanguageSwitcher />
          <ThemeSwitcher compact />
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <Card className="w-full max-w-lg rounded-2xl animate-page-in">
          <CardHeader className="items-center text-center space-y-3">
            <div className="flex items-center justify-center gap-3">
              <TintedIcon icon={Blocks} tone="cyan" size="lg" />
              <ArrowLeftRight className="size-4 text-muted-foreground" />
              <BrandLogo size="lg" />
            </div>
            <div className="space-y-1">
              <CardTitle className="text-lg font-bold">{t('auth.oauthConsentTitle')}</CardTitle>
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
                <Skeleton className="h-12 w-full rounded-xl" />
                <Skeleton className="h-12 w-full rounded-xl" />
              </div>
            )}

            {error && (
              <Alert variant="destructive">
                <AlertCircle className="size-4" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {details && (
              <>
                {details.resources.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-semibold text-muted-foreground">{t('auth.oauthTargetResources')}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {details.resources.map((resource) => (
                        <Badge key={resource} variant="info" className="font-mono text-[11px]">
                          {resource}
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <p className="text-xs font-semibold text-muted-foreground">{t('auth.oauthRequestedScopes')}</p>
                  <div className="space-y-2">
                    {details.scopes.map((scope) => {
                      const checked = selectedScopes.includes(scope)
                      return (
                        <label
                          key={scope}
                          className={`flex items-start gap-3 rounded-xl border px-3.5 py-2.5 cursor-pointer transition-all ${
                            checked
                              ? 'border-primary/45 bg-primary/5 shadow-2xs'
                              : 'border-border bg-card hover:bg-muted/40'
                          }`}
                        >
                          <Checkbox
                            checked={checked}
                            onCheckedChange={() => toggleScope(scope)}
                            className="mt-0.5"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-medium leading-tight">
                              {t(`auth.scopes.${scope}`)}
                            </div>
                            <div className="font-mono text-[11px] text-muted-foreground mt-0.5">{scope}</div>
                          </div>
                        </label>
                      )
                    })}
                  </div>
                </div>
              </>
            )}
          </CardContent>

          {details && (
            <CardFooter className="justify-end gap-2 border-t pt-4">
              <Button variant="outline" onClick={() => submitDecision(false)} disabled={submitting}>
                {t('auth.oauthDeny')}
              </Button>
              <Button onClick={() => submitDecision(true)} disabled={submitting}>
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
