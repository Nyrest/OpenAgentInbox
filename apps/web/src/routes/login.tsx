import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { KeyRound, Mail, ShieldCheck } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { LanguageSwitcher, ThemeSwitcher } from '@/components/preference-controls'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { authClient } from '@/lib/auth-client'
import { getAuthCapabilities } from '@/server/auth.functions'

export const Route = createFileRoute('/login')({
  loader: () => getAuthCapabilities(),
  component: LoginPage,
})

function LoginPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const capabilities = Route.useLoaderData()
  const [mode, setMode] = useState<'sign-in' | 'sign-up'>('sign-in')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [twoFactorRequired, setTwoFactorRequired] = useState(false)
  const [totpCode, setTotpCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [lastMethod, setLastMethod] = useState<string | null>(null)

  useEffect(() => {
    try {
      const method = authClient.getLastUsedLoginMethod()
      if (method) setLastMethod(method)
    } catch {
      // Ignore if cookie unavailable.
    }
  }, [])

  function postAuthDestination() {
    if (typeof window === 'undefined') return '/'
    const params = new URLSearchParams(window.location.search)
    const redirect = params.get('redirect')
    if (redirect && redirect.startsWith('/') && !redirect.startsWith('//')) return redirect
    if (params.has('client_id') && params.has('sig')) {
      return `/oauth/consent${window.location.search}`
    }
    return '/'
  }

  async function finishRedirect() {
    const target = postAuthDestination()
    if (target.startsWith('/oauth/')) {
      window.location.assign(target)
      return
    }
    await navigate({ to: '/' })
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      if (mode === 'sign-up') {
        const res = await authClient.signUp.email({ email, password, name })
        if (res.error) {
          setError(res.error.message || t('auth.signUpDisabled'))
          return
        }
        await finishRedirect()
        return
      }
      const res = await authClient.signIn.email({ email, password })
      if (res.error) {
        setError(res.error.message || t('auth.invalidCredentials'))
        return
      }
      if (res.data && 'twoFactorRedirect' in res.data && res.data.twoFactorRedirect) {
        setTwoFactorRequired(true)
        return
      }
      await finishRedirect()
    } catch {
      setError(t('common.unexpectedError'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handleTwoFactor(event: FormEvent) {
    event.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      const res = await authClient.twoFactor.verifyTotp({ code: totpCode })
      if (res.error) {
        setError(res.error.message || t('auth.invalidCredentials'))
        return
      }
      await finishRedirect()
    } catch {
      setError(t('common.unexpectedError'))
    } finally {
      setSubmitting(false)
    }
  }

  async function handlePasskey() {
    setError(null)
    setSubmitting(true)
    try {
      const res = await authClient.signIn.passkey()
      if (res?.error) {
        setError(res.error.message || t('auth.invalidCredentials'))
        return
      }
      await finishRedirect()
    } catch {
      setError(t('common.unexpectedError'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen flex flex-col bg-background" data-route="login">
      <header className="flex items-center justify-between px-4 sm:px-6 h-14 border-b">
        <div className="flex items-center gap-2 font-semibold text-sm tracking-tight">
          <div className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Mail className="size-4" />
          </div>
          <span>{t('app.name')}</span>
        </div>
        <div className="flex items-center gap-1">
          <LanguageSwitcher persist={false} />
          <ThemeSwitcher persist={false} compact />
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <Card className="w-full max-w-md">
          <CardHeader>
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-lg">
                {twoFactorRequired
                  ? t('auth.twoFactorTitle')
                  : mode === 'sign-in'
                    ? t('auth.signInTitle')
                    : t('auth.signUpTitle')}
              </CardTitle>
              {lastMethod && mode === 'sign-in' && !twoFactorRequired && (
                <Badge variant="secondary" className="text-[11px]">
                  {t('auth.lastUsedHint', { method: lastMethod })}
                </Badge>
              )}
            </div>
            <CardDescription>
              {mode === 'sign-in' ? t('auth.signInSubtitle') : t('auth.signUpSubtitle')}
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-4">
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {twoFactorRequired ? (
              <form onSubmit={handleTwoFactor} className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="totp">{t('auth.twoFactorCode')}</Label>
                  <Input
                    id="totp"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value)}
                    placeholder="000000"
                    required
                  />
                </div>
                <Button type="submit" className="w-full" disabled={submitting}>
                  <ShieldCheck className="size-4" />
                  <span>{t('auth.twoFactorVerify')}</span>
                </Button>
              </form>
            ) : (
              <form onSubmit={handleSubmit} className="space-y-4">
                {mode === 'sign-up' && (
                  <div className="space-y-1.5">
                    <Label htmlFor="name">{t('auth.name')}</Label>
                    <Input
                      id="name"
                      autoComplete="name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder={t('auth.namePlaceholder')}
                      required
                    />
                  </div>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="email">{t('auth.email')}</Label>
                  <Input
                    id="email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder={t('auth.emailPlaceholder')}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="password">{t('auth.password')}</Label>
                  <Input
                    id="password"
                    type="password"
                    autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t('auth.passwordPlaceholder')}
                    minLength={12}
                    required
                  />
                </div>
                <Button type="submit" className="w-full" disabled={submitting}>
                  {submitting
                    ? mode === 'sign-in'
                      ? t('auth.signingIn')
                      : t('auth.signingUp')
                    : mode === 'sign-in'
                      ? t('auth.signIn')
                      : t('auth.signUp')}
                </Button>
              </form>
            )}

            {mode === 'sign-in' && !twoFactorRequired && capabilities.passkeyEnabled && (
              <Button variant="outline" className="w-full" onClick={handlePasskey} disabled={submitting}>
                <KeyRound className="size-4" />
                <span>{t('auth.passkeySignIn')}</span>
              </Button>
            )}

            {capabilities.allowSignUp && !twoFactorRequired && (
              <div className="text-center pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setError(null)
                    setMode(mode === 'sign-in' ? 'sign-up' : 'sign-in')
                  }}
                  className="text-xs text-muted-foreground hover:text-foreground underline-offset-4 hover:underline cursor-pointer"
                >
                  {mode === 'sign-in' ? t('auth.switchToSignUp') : t('auth.switchToSignIn')}
                </button>
              </div>
            )}
          </CardContent>
        </Card>
      </main>
    </div>
  )
}
