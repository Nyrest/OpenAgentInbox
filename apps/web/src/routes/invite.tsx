import { useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { authClient } from '@/lib/auth-client'
import { acceptOrganizationInvitation, getOrganizationInvitation, registerOrganizationInvitee } from '@/server/org.functions'

const invitationStorageKey = 'oai_invitation'

export const Route = createFileRoute('/invite')({
  head: () => ({ meta: [{ name: 'referrer', content: 'no-referrer' }] }),
  component: InvitationPage,
})

function InvitationPage() {
  const queryClient = useQueryClient()
  const { t } = useTranslation()
  const [target, setTarget] = useState<Awaited<ReturnType<typeof getOrganizationInvitation>> | undefined>(undefined)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  useEffect(() => {
    const fragment = window.location.hash.slice(1)
    let code = fragment
    try {
      code ||= window.sessionStorage.getItem(invitationStorageKey) ?? ''
      if (fragment) {
        window.sessionStorage.setItem(invitationStorageKey, fragment)
        window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
      }
    } catch {
      // A recipient can still open a fresh invitation link with session storage disabled.
    }
    if (!code) {
      setTarget(null)
      return
    }
    setToken(code)
    let active = true
    void getOrganizationInvitation({ data: { token: code } }).then((result) => {
      if (active) setTarget(result)
    }).catch(() => {
      if (active) setTarget(null)
    })
    return () => { active = false }
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!target) return
    setError(false)
    setBusy(true)
    try {
      if (target.signedIn) await acceptOrganizationInvitation({ data: { token } })
      else {
        const fields = new FormData(event.currentTarget)
        await registerOrganizationInvitee({ data: {
          token, name: String(fields.get('name') ?? ''), password: String(fields.get('password') ?? ''),
        } })
      }
      try { window.sessionStorage.removeItem(invitationStorageKey) } catch { /* Storage is disabled. */ }
      window.location.assign(target.signedIn ? '/' : '/login')
    } catch {
      setError(true)
      setBusy(false)
    }
  }

  async function switchAccount() {
    setError(false)
    setBusy(true)
    try {
      const result = await authClient.signOut()
      if (result.error) throw new Error()
      queryClient.clear()
      window.location.assign('/invite')
    } catch {
      setError(true)
      setBusy(false)
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center p-5">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>{target ? t('invitation.title', { organization: target.organizationName }) : t('app.name')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {target === undefined ? <p role="status">{t('common.loading')}</p>
            : target === null ? <p>{t('invitation.unavailable')}</p>
            : target.signedIn ? target.matches ? (
              <form onSubmit={submit}>
                <Button type="submit" disabled={busy}>{t('invitation.accept')}</Button>
              </form>
            ) : (
              <div className="space-y-4">
                <p>{t('invitation.emailMismatch')}</p>
                <Button onClick={switchAccount} disabled={busy}>{t('common.signOut')}</Button>
              </div>
            ) : target.hasAccount ? (
              <div className="space-y-4">
                <p>{t('invitation.signInTitle')}</p>
                <p className="break-all text-sm text-muted-foreground">{target.email}</p>
                <Button asChild><a href="/login?redirect=/invite">{t('auth.signIn')}</a></Button>
              </div>
            ) : (
              <form onSubmit={submit} className="space-y-4">
                <p>{t('invitation.registerTitle')}</p>
                <div className="space-y-2">
                  <Label htmlFor="invite-email">{t('auth.email')}</Label>
                  <Input id="invite-email" type="email" value={target.email} autoComplete="username" readOnly />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="invite-name">{t('auth.name')}</Label>
                  <Input id="invite-name" name="name" autoComplete="name" required maxLength={120} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="invite-password">{t('auth.password')}</Label>
                  <Input id="invite-password" name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} />
                </div>
                <Button type="submit" disabled={busy}>{t('auth.signUp')}</Button>
              </form>
            )}
          {error && <Alert variant="destructive"><AlertDescription>
            {t(target?.signedIn ? 'common.unexpectedError' : 'invitation.registrationFailed')}
          </AlertDescription></Alert>}
        </CardContent>
      </Card>
    </main>
  )
}
