import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { AuthPageShell } from '@/components/auth-page-shell'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/toast'
import { redeemPasswordResetLink } from '@/server/auth.functions'

export const Route = createFileRoute('/reset-password')({
  validateSearch: (search) => ({
    token: typeof search.token === 'string' && search.token.length <= 128 ? search.token : undefined,
  }),
  head: () => ({ meta: [{ name: 'referrer', content: 'no-referrer' }] }),
  component: ResetPasswordPage,
})

function ResetPasswordPage() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const navigate = useNavigate()
  const { token } = Route.useSearch()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'invalid' | 'mismatch' | 'unexpected'>()
  const invalid = !token || error === 'invalid'

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!token) return
    const fields = new FormData(event.currentTarget)
    const newPassword = String(fields.get('password') ?? '')
    if (newPassword !== fields.get('confirmPassword')) return setError('mismatch')
    setBusy(true)
    setError(undefined)
    try {
      const changed = await redeemPasswordResetLink({ data: { token, newPassword } })
      if (!changed) return setError('invalid')
      await navigate({ to: '/login', replace: true })
      notify(t('auth.passwordResetDone'), 'success')
    } catch {
      setError('unexpected')
    } finally {
      setBusy(false)
    }
  }

  return (
    <AuthPageShell route="reset-password">
      <Card className="w-full max-w-md animate-page-in">
        <CardHeader>
          <CardTitle className="text-xl">{t('resetPassword.title')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {(invalid || error) && (
            <Alert variant="destructive">
              <AlertDescription>
                {t(invalid ? 'resetPassword.invalid' : error === 'mismatch' ? 'welcome.passwordMismatch' : 'common.unexpectedError')}
              </AlertDescription>
            </Alert>
          )}
          {!invalid && (
            <form onSubmit={submit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="reset-password">{t('auth.password')}</Label>
                <Input id="reset-password" name="password" type="password" autoComplete="new-password"
                  placeholder={t('welcome.passwordHint')} minLength={12} maxLength={128} required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="reset-password-confirm">{t('welcome.confirmPassword')}</Label>
                <Input id="reset-password-confirm" name="confirmPassword" type="password" autoComplete="new-password"
                  minLength={12} maxLength={128} required aria-invalid={error === 'mismatch'} />
              </div>
              <Button type="submit" size="lg" className="w-full" disabled={busy}>{t('resetPassword.submit')}</Button>
            </form>
          )}
        </CardContent>
      </Card>
    </AuthPageShell>
  )
}
