import { useForm } from '@tanstack/react-form'
import { Eye, EyeOff, KeyRound } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TintedIcon } from '@/components/brand-icons'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/toast'
import { authClient } from '@/lib/auth-client'
import { PASSWORD_LIMITS } from '@/lib/auth-constants'

const fields = ['currentPassword', 'newPassword', 'confirmNewPassword'] as const
type PasswordField = typeof fields[number]
const { minPasswordLength: min, maxPasswordLength: max } = PASSWORD_LIMITS

export function ChangePasswordCard({ hasPassword }: { hasPassword: boolean }) {
  const { t } = useTranslation()
  return (
    <Card>
      <CardHeader className="flex-row items-center gap-3 space-y-0 border-b border-border/70 pb-4">
        <TintedIcon icon={KeyRound} tone="primary" />
        <CardTitle>{t('settings.changePassword')}</CardTitle>
      </CardHeader>
      <CardContent className="pt-5">
        {hasPassword ? <PasswordForm /> : <p className="text-sm text-muted-foreground">{t('settings.noPassword')}</p>}
      </CardContent>
    </Card>
  )
}

function PasswordForm() {
  const { t } = useTranslation()
  const { notify } = useToast()
  const [error, setError] = useState<'current' | 'form' | null>(null)
  const inputs = useRef<Partial<Record<PasswordField, HTMLInputElement | null>>>({})
  const [submitting, setSubmitting] = useState(false)
  const [visible, setVisible] = useState<Partial<Record<PasswordField, boolean>>>({})
  const form = useForm({
    defaultValues: { currentPassword: '', newPassword: '', confirmNewPassword: '', revokeOtherSessions: true },
    onSubmitInvalid: ({ formApi }) => {
      const first = fields.find(name => formApi.getFieldMeta(name)?.errors.length)
      if (first) inputs.current[first]?.focus()
    },
    onSubmit: async ({ value: { currentPassword, newPassword, revokeOtherSessions }, formApi }) => {
      setSubmitting(true)
      try {
        const result = await authClient.changePassword({ currentPassword, newPassword, revokeOtherSessions })
        if (result.error) {
          if (result.error.code === 'INVALID_PASSWORD') {
            setError('current')
            inputs.current.currentPassword?.focus()
            inputs.current.currentPassword?.select()
          } else {
            setError('form')
          }
          return
        }
        formApi.reset()
        setVisible({})
        notify(t('settings.passwordChanged'), 'success')
      } catch {
        setError('form')
      } finally {
        setSubmitting(false)
      }
    },
  })

  return (
    <form noValidate className="max-w-md space-y-4" onSubmit={event => {
      event.preventDefault()
      if (form.state.isSubmitting) return
      setError(null)
      void form.handleSubmit()
    }}>
      <fieldset className="min-w-0 space-y-4" aria-busy={submitting}>
        {fields.map(name => (
          <form.Field key={name} name={name} validators={{
            onSubmit: ({ value, fieldApi }) => {
              if (!value) return 'common.required' as const
              if (name === 'newPassword') {
                if (value.length < min || value.length > max) return 'settings.passwordLength' as const
                if (value === fieldApi.form.state.values.currentPassword) return 'settings.passwordUnchanged' as const
              }
              if (name === 'confirmNewPassword' && value !== fieldApi.form.state.values.newPassword) {
                return 'welcome.passwordMismatch' as const
              }
            },
          }}>
            {field => {
              const current = name === 'currentPassword'
              const issue = current && error === 'current' ? 'settings.incorrectPassword' : field.state.meta.errors[0]
              const id = `change-${name}`
              return (
                <div className="space-y-1.5">
                  <Label htmlFor={id}>{t(`settings.${name}`)}</Label>
                  <div className="relative">
                    <Input id={id} name={name} required className="pr-10"
                      ref={input => { inputs.current[name] = input }} readOnly={submitting}
                      type={visible[name] ? 'text' : 'password'}
                      autoComplete={current ? 'current-password' : 'new-password'}
                      aria-invalid={Boolean(issue)} aria-describedby={issue ? `${id}-error` : undefined}
                      value={field.state.value} onBlur={field.handleBlur}
                      onChange={event => {
                        if (current || error === 'form') setError(null)
                        field.handleChange(event.target.value)
                      }} />
                    <Button variant="ghost" size="icon-sm" className="absolute top-0.5 right-1"
                      aria-controls={id} aria-label={t(visible[name] ? 'settings.hidePassword' : 'settings.showPassword')}
                      onClick={() => setVisible(prev => ({ ...prev, [name]: !prev[name] }))}>
                      {visible[name] ? <EyeOff /> : <Eye />}
                    </Button>
                  </div>
                  {issue && <p id={`${id}-error`} role="alert" className="text-xs text-destructive">{t(issue, { min, max })}</p>}
                </div>
              )
            }}
          </form.Field>
        ))}
        <form.Field name="revokeOtherSessions">
          {field => (
            <Label className="flex items-center gap-2">
              <Checkbox disabled={submitting} checked={field.state.value} onCheckedChange={value => field.handleChange(value === true)} />
              {t('settings.revokeOtherSessions')}
            </Label>
          )}
        </form.Field>
        {error === 'form' && <p role="alert" className="text-sm text-destructive">{t('common.unexpectedError')}</p>}
        <Button type="submit" size="sm" loading={submitting}>{t('settings.changePassword')}</Button>
      </fieldset>
    </form>
  )
}
