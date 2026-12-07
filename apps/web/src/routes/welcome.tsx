import { createFileRoute } from '@tanstack/react-router'
import { ArrowRight } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { AuthPageShell } from '@/components/auth-page-shell'
import { CopyButton } from '@/components/copy-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { createInitialAdministrator } from '@/server/initial-setup.functions'

const setupTokenKey = 'oai_setup_token'
const logsCommand = 'docker compose logs app | grep welcome'
const errorMessages = {
  invalid_token: 'welcome.errors.invalidToken',
  already_initialized: 'welcome.errors.alreadyInitialized',
  email_taken: 'welcome.errors.emailTaken',
  invalid_input: 'welcome.errors.generic',
} as const

export const Route = createFileRoute('/welcome')({
  head: () => ({ meta: [{ name: 'referrer', content: 'no-referrer' }] }),
  component: WelcomePage,
})

function WelcomePage() {
  const { t } = useTranslation()
  const [token, setToken] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [validation, setValidation] = useState<'short' | 'mismatch' | null>(null)
  const [error, setError] = useState<keyof typeof errorMessages | null>(null)

  useEffect(() => {
    const fragment = new URLSearchParams(window.location.hash.slice(1)).get('token')
    if (fragment !== null) {
      setToken(fragment)
      try { window.sessionStorage.setItem(setupTokenKey, fragment) } catch { /* Storage is disabled. */ }
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
    } else {
      try { setToken(window.sessionStorage.getItem(setupTokenKey) ?? '') } catch { /* Storage is disabled. */ }
    }
  }, [])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError(null)
    const fields = new FormData(event.currentTarget)
    const password = String(fields.get('password') ?? '')
    if (password.length < 12) return setValidation('short')
    if (password !== fields.get('confirmPassword')) return setValidation('mismatch')
    setValidation(null)
    setSubmitting(true)
    try {
      const result = await createInitialAdministrator({ data: {
        token, password,
        name: String(fields.get('name') ?? ''),
        email: String(fields.get('email') ?? ''),
      } })
      if (!result.ok) {
        setError(result.code)
        return
      }
      try { window.sessionStorage.removeItem(setupTokenKey) } catch { /* Storage is disabled. */ }
      window.location.assign('/setup')
    } catch {
      setError('invalid_input')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthPageShell route="welcome">
      <Card className="w-full max-w-md animate-page-in">
        <CardHeader className="space-y-2 pb-2">
          <CardTitle className="text-xl">{t('welcome.title')}</CardTitle>
          <CardDescription>{t('welcome.subtitle')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && <Alert variant="destructive"><AlertDescription>{t(errorMessages[error])}</AlertDescription></Alert>}
          {token ? (
            <form onSubmit={handleSubmit} className="space-y-4">
              <fieldset disabled={submitting} className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="name">{t('welcome.name')}</Label>
                  <Input id="name" name="name" autoComplete="name" required maxLength={120} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="email">{t('welcome.email')}</Label>
                  <Input id="email" name="email" type="email" autoComplete="email" required />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="password">{t('welcome.password')}</Label>
                  <Input id="password" name="password" type="password" autoComplete="new-password" required maxLength={128}
                    aria-invalid={validation === 'short'} aria-describedby="password-hint" onChange={() => setValidation(null)} />
                  <p id="password-hint" className={validation === 'short' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'} aria-live="polite">
                    {t('welcome.passwordHint')}
                  </p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="confirmPassword">{t('welcome.confirmPassword')}</Label>
                  <Input id="confirmPassword" name="confirmPassword" type="password" autoComplete="new-password" required maxLength={128}
                    aria-invalid={validation === 'mismatch'} aria-describedby={validation === 'mismatch' ? 'password-mismatch' : undefined}
                    onChange={() => setValidation(null)} />
                  {validation === 'mismatch' && <p id="password-mismatch" className="text-sm text-destructive" role="alert">{t('welcome.passwordMismatch')}</p>}
                </div>
                <Button type="submit" size="lg" className="w-full" disabled={submitting}>
                  <span>{t('welcome.submit')}</span>
                  <ArrowRight className="size-4" />
                </Button>
              </fieldset>
            </form>
          ) : (
            <div className="space-y-2">
              <h2 className="font-semibold text-sm">{t('welcome.needLinkTitle')}</h2>
              <p className="text-sm text-muted-foreground">{t('welcome.needLinkBody')}</p>
              <div className="code-surface rounded-lg border p-3.5 flex flex-wrap items-center justify-between gap-3">
                <code className="font-mono text-xs break-all select-all">{logsCommand}</code>
                <CopyButton value={logsCommand} size="icon-sm" onCode />
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </AuthPageShell>
  )
}
