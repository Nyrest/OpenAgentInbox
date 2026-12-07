import { createFileRoute } from '@tanstack/react-router'
import { ArrowRight, KeyRound, ShieldCheck } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { AuthPageShell } from '@/components/auth-page-shell'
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
  const capabilities = Route.useLoaderData()
  const [mode, setMode] = useState<'sign-in' | 'sign-up'>('sign-in')
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [twoFactorRequired, setTwoFactorRequired] = useState(false)
  const [totpCode, setTotpCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [showPasswordHelp, setShowPasswordHelp] = useState(false)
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
    if (redirect === '/invite') return redirect
    if (params.has('client_id') && params.has('sig')) {
      return `/oauth/consent${window.location.search}`
    }
    return '/'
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
        window.location.assign(postAuthDestination())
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
      window.location.assign(postAuthDestination())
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
      window.location.assign(postAuthDestination())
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
      window.location.assign(postAuthDestination())
    } catch {
      setError(t('common.unexpectedError'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthPageShell route="login">
      <Card className="w-full max-w-md animate-page-in">
        <CardHeader className="space-y-2 pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-xl">
              {twoFactorRequired
                ? t('auth.twoFactorTitle')
                : mode === 'sign-in'
                  ? t('auth.signInTitle')
                  : t('auth.signUpTitle')}
            </CardTitle>
            {lastMethod && mode === 'sign-in' && !twoFactorRequired && (
              <Badge variant="default">{t('auth.lastUsedHint', { method: lastMethod })}</Badge>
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
                  className="font-mono tracking-widest text-center text-base"
                  required
                />
              </div>
              <Button type="submit" size="lg" className="w-full" disabled={submitting}>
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
              <Button type="submit" size="lg" className="w-full" disabled={submitting}>
                <span>
                  {submitting
                    ? mode === 'sign-in'
                      ? t('auth.signingIn')
                      : t('auth.signingUp')
                    : mode === 'sign-in'
                      ? t('auth.signIn')
                      : t('auth.signUp')}
                </span>
                <ArrowRight className="size-4" />
              </Button>
            </form>
          )}

          {mode === 'sign-in' && !twoFactorRequired && (
            <Button variant="outline" size="lg" className="w-full" onClick={handlePasskey} disabled={submitting}>
              <KeyRound className="size-4 text-primary" />
              <span>{t('auth.passkeySignIn')}</span>
            </Button>
          )}

          {mode === 'sign-in' && !twoFactorRequired && (
            <div className="space-y-2 text-center">
              <Button type="button" variant="link" size="sm"
                aria-expanded={showPasswordHelp} aria-controls="forgot-password-help"
                onClick={() => setShowPasswordHelp((shown) => !shown)}>
                {t('auth.forgotPassword')}
              </Button>
              <p id="forgot-password-help" hidden={!showPasswordHelp} className="text-sm text-muted-foreground">
                {t('auth.forgotPasswordHelp')}
              </p>
            </div>
          )}

          {capabilities.allowSignUp && !twoFactorRequired && (
            <div className="text-center pt-1">
              <button
                type="button"
                onClick={() => {
                  setError(null)
                  setMode(mode === 'sign-in' ? 'sign-up' : 'sign-in')
                }}
                className="text-xs font-medium text-primary hover:underline underline-offset-4 cursor-pointer"
              >
                {mode === 'sign-in' ? t('auth.switchToSignUp') : t('auth.switchToSignIn')}
              </button>
            </div>
          )}
        </CardContent>
      </Card>
    </AuthPageShell>
  )
}
