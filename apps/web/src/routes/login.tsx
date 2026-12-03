import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { ArrowRight, KeyRound, Plug, ShieldCheck, Sparkles, Terminal } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandLogo, TintedIcon } from '@/components/brand-icons'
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
    <div className="min-h-screen grid lg:grid-cols-12 bg-background bg-surface-glow" data-route="login">
      {/* Left Brand Showcase (Desktop) */}
      <section className="hidden lg:flex lg:col-span-6 xl:col-span-7 relative overflow-hidden flex-col justify-between p-10 xl:p-14 border-r border-border/60 bg-sidebar/60">
        <div className="pointer-events-none absolute -top-24 -left-24 size-96 rounded-full bg-indigo-500/20 blur-3xl animate-float-glow" />
        <div className="pointer-events-none absolute bottom-0 right-0 size-80 rounded-full bg-cyan-500/15 blur-3xl animate-float-glow" />

        <div className="relative flex items-center gap-3">
          <BrandLogo size="md" />
          <span className="font-bold text-base tracking-tight">{t('app.name')}</span>
        </div>

        <div className="relative max-w-xl space-y-7">
          <div className="space-y-3">
            <Badge variant="default" className="gap-1.5 px-3 py-1">
              <Sparkles className="size-3" />
              <span>{t('app.tagline')}</span>
            </Badge>
            <h1 className="text-3xl xl:text-4xl font-bold tracking-tight leading-[1.15] text-foreground">
              {t('auth.heroTitle')}
            </h1>
            <p className="text-sm xl:text-base text-muted-foreground leading-relaxed">
              {t('auth.heroSubtitle')}
            </p>
          </div>

          <div className="space-y-3">
            <div className="flex items-start gap-3.5 rounded-xl border bg-card/75 backdrop-blur-sm p-3.5 shadow-2xs animate-card-in stagger-1">
              <TintedIcon icon={Plug} tone="orange" size="sm" className="mt-0.5" />
              <p className="text-xs xl:text-sm text-foreground/90 leading-relaxed">{t('auth.highlights.providers')}</p>
            </div>
            <div className="flex items-start gap-3.5 rounded-xl border bg-card/75 backdrop-blur-sm p-3.5 shadow-2xs animate-card-in stagger-2">
              <TintedIcon icon={ShieldCheck} tone="emerald" size="sm" className="mt-0.5" />
              <p className="text-xs xl:text-sm text-foreground/90 leading-relaxed">{t('auth.highlights.security')}</p>
            </div>
            <div className="flex items-start gap-3.5 rounded-xl border bg-card/75 backdrop-blur-sm p-3.5 shadow-2xs animate-card-in stagger-3">
              <TintedIcon icon={Terminal} tone="cyan" size="sm" className="mt-0.5" />
              <p className="text-xs xl:text-sm text-foreground/90 leading-relaxed">{t('auth.highlights.mcp')}</p>
            </div>
          </div>
        </div>

        <div className="relative text-xs text-muted-foreground">
          {t('app.name')} · REST API · Streamable HTTP MCP · OAuth 2.1
        </div>
      </section>

      {/* Right Sign-In Column */}
      <div className="lg:col-span-6 xl:col-span-5 flex flex-col">
        <header className="flex items-center justify-between px-4 sm:px-6 h-14">
          <div className="flex lg:hidden items-center gap-2 font-bold text-sm tracking-tight">
            <BrandLogo size="sm" />
            <span>{t('app.name')}</span>
          </div>
          <div className="flex items-center gap-1 ml-auto">
            <LanguageSwitcher persist={false} />
            <ThemeSwitcher persist={false} compact />
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center p-4 sm:p-8">
          <Card className="w-full max-w-md animate-page-in rounded-2xl border-border/80">
            <CardHeader className="space-y-2 pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-xl font-bold">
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

              {mode === 'sign-in' && !twoFactorRequired && capabilities.passkeyEnabled && (
                <Button variant="outline" size="lg" className="w-full" onClick={handlePasskey} disabled={submitting}>
                  <KeyRound className="size-4 text-primary" />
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
                    className="text-xs font-medium text-primary hover:underline underline-offset-4 cursor-pointer"
                  >
                    {mode === 'sign-in' ? t('auth.switchToSignUp') : t('auth.switchToSignIn')}
                  </button>
                </div>
              )}
            </CardContent>
          </Card>
        </main>
      </div>
    </div>
  )
}
