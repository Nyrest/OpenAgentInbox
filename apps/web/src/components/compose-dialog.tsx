import { useForm } from '@tanstack/react-form'
import { CalendarClock, Clock, Code2, FileText, Forward, Loader2, Paperclip, Reply, Save, Send, Trash2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TintedIcon } from '@/components/brand-icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/components/ui/toast'
import { usePreferences } from '@/lib/preferences'
import { inOneHour, scheduleInstant, type ScheduleTime, tomorrowAtNine } from '@/lib/zoned-time'
import { useWorkspace } from '@/lib/workspace'
import { createDraft, scheduleDraft, updateDraft } from '@/server/drafts.functions'
import {
  deleteDraftAttachment,
  forwardMessage,
  replyToMessage,
  sendMessage,
  uploadDraftAttachment,
} from '@/server/messages.functions'

export type ComposeMode =
  | { kind: 'new'; defaultInboxId?: string }
  | { kind: 'reply'; inboxId: string; messageId: string; replyAll?: boolean; subject: string }
  | { kind: 'forward'; inboxId: string; messageId: string; subject: string }
  | {
      kind: 'draft'
      inboxId: string
      draftId: string
      revision: number
      subject: string
      to: string
      cc: string
      bcc: string
      textBody: string
      htmlBody: string
      attachments: DraftAttachment[]
    }

type InboxOption = { id: string; email: string; displayName: string | null }
type DraftAttachment = { id: string; filename: string | null; sizeBytes: number }

function parseAddresses(raw: string): { address: string }[] {
  return raw
    .split(/[,\n;]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((address) => ({ address }))
}

export function composeValues(mode: ComposeMode) {
  let subject = mode.kind === 'draft' ? mode.subject : ''
  if (mode.kind === 'reply' || mode.kind === 'forward') {
    const prefix = mode.kind === 'reply' ? 'Re:' : 'Fwd:'
    subject = mode.subject.toLowerCase().startsWith(prefix.toLowerCase()) ? mode.subject : `${prefix} ${mode.subject}`
  }

  return {
    inboxId: mode.kind === 'new' ? (mode.defaultInboxId ?? '') : mode.inboxId,
    to: mode.kind === 'draft' ? mode.to : '',
    cc: mode.kind === 'draft' ? mode.cc : '',
    bcc: mode.kind === 'draft' ? mode.bcc : '',
    subject,
    textBody: mode.kind === 'draft' ? mode.textBody : '',
    htmlBody: mode.kind === 'draft' ? mode.htmlBody : '',
  }
}

export function sendFields(values: ReturnType<typeof composeValues>) {
  return {
    subject: values.subject,
    textBody: values.textBody || undefined,
    htmlBody: values.htmlBody || undefined,
  }
}

export function draftPayload(values: ReturnType<typeof composeValues>) {
  const recipients = [
    ...parseAddresses(values.to).map((r) => ({ kind: 'to' as const, email: r.address })),
    ...parseAddresses(values.cc).map((r) => ({ kind: 'cc' as const, email: r.address })),
    ...parseAddresses(values.bcc).map((r) => ({ kind: 'bcc' as const, email: r.address })),
  ]
  return {
    inboxId: values.inboxId,
    recipients,
    subject: values.subject,
    textBody: values.textBody || null,
    htmlBody: values.htmlBody || null,
  }
}

export function ComposeDialog({
  open,
  onOpenChange,
  mode,
  inboxes,
  onSuccess,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: ComposeMode
  inboxes: InboxOption[]
  onSuccess: (action: 'send' | 'draft' | 'schedule', inboxId: string) => void
}) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const { timezone } = usePreferences()
  const composition = useRef(0)
  const { mobileMenuButton } = useWorkspace()
  const [bodyTab, setBodyTab] = useState<'plain' | 'html'>('plain')
  const [showCcBcc, setShowCcBcc] = useState(false)
  const [showSchedule, setShowSchedule] = useState(false)
  const [scheduledAt, setScheduledAt] = useState<ScheduleTime>({ local: '' })
  const [draftState, setDraftState] = useState<{ id: string; revision: number } | null>(null)
  const [attachments, setAttachments] = useState<DraftAttachment[]>([])
  const [pending, setPending] = useState<string | null>(null)
  const busy = pending !== null
  const sendKeys = useRef(new Map<string, string>())
  const scheduleAttempt = useRef<{
    fingerprint: string
    data: Parameters<typeof scheduleDraft>[0]['data']
  } | null>(null)
  const firstInboxId = inboxes[0]?.id

  const form = useForm({
    defaultValues: composeValues(mode),
    onSubmit: async ({ value }) => {
      await handleSendNow(value)
    },
  })

  useLayoutEffect(() => {
    if (!open) return
    setPending(null)
    setShowSchedule(false)
    setShowCcBcc(mode.kind === 'draft' && Boolean(mode.cc || mode.bcc))
    setScheduledAt({ local: '' })
    setAttachments(mode.kind === 'draft' ? mode.attachments : [])
    setDraftState(mode.kind === 'draft' ? { id: mode.draftId, revision: mode.revision } : null)
    sendKeys.current.clear()
    scheduleAttempt.current = null
    form.reset(composeValues(mode))
    return () => { composition.current++ }
  }, [open, mode, form])

  useEffect(() => {
    if (open && firstInboxId && !form.state.values.inboxId) form.setFieldValue('inboxId', firstInboxId)
  }, [open, mode, form, firstInboxId])

  async function runOperation(name: string, operation: (current: () => boolean) => Promise<void>) {
    if (busy) return
    const token = composition.current
    const current = () => token === composition.current
    setPending(name)
    try {
      await operation(current)
    } catch (err) {
      if (current()) notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      if (current()) setPending(null)
    }
  }

  async function ensureDraft(values: typeof form.state.values, current: () => boolean) {
    const data = draftPayload(values)
    const saved = draftState
      ? await updateDraft({ data: { ...data, draftId: draftState.id, revision: draftState.revision } })
      : await createDraft({ data })
    if (!current()) return null
    const next = { id: saved.id, revision: saved.revision }
    setDraftState(next)
    return next
  }

  function withSendKey<T extends object>(data: T) {
    const payload = JSON.stringify(data)
    const idempotencyKey = sendKeys.current.get(payload) ?? crypto.randomUUID()
    sendKeys.current.set(payload, idempotencyKey)
    return { ...data, idempotencyKey }
  }

  async function handleSendNow(values: typeof form.state.values) {
    return runOperation('send', async current => {
      const common = {
        ...sendFields(values),
        ...(draftState ? { draftId: draftState.id, attachmentIds: attachments.map((attachment) => attachment.id) } : {}),
      }

      if (mode.kind === 'reply') {
        await replyToMessage({
          data: withSendKey({
            inboxId: mode.inboxId,
            messageId: mode.messageId,
            replyAll: mode.replyAll,
            ...common,
          }),
        })
      } else if (mode.kind === 'forward') {
        await forwardMessage({
          data: withSendKey({
            inboxId: mode.inboxId,
            messageId: mode.messageId,
            to: parseAddresses(values.to),
            cc: parseAddresses(values.cc),
            bcc: parseAddresses(values.bcc),
            ...common,
          }),
        })
      } else {
        await sendMessage({
          data: withSendKey({
            inboxId: values.inboxId,
            to: parseAddresses(values.to),
            cc: parseAddresses(values.cc),
            bcc: parseAddresses(values.bcc),
            ...common,
          }),
        })
      }
      if (!current()) return
      notify(t('inbox.sentToast'), 'success')
      onSuccess('send', form.state.values.inboxId)
      onOpenChange(false)
    })
  }

  async function handleSaveDraft() {
    return runOperation('draft', async current => {
      await ensureDraft(form.state.values, current)
      if (!current()) return
      notify(t('inbox.draftSavedToast'), 'success')
      onSuccess('draft', form.state.values.inboxId)
    })
  }

  async function handleSchedule() {
    if (!scheduledAt.local || busy) return
    return runOperation('schedule', async current => {
      const values = form.state.values
      const dueAt = scheduleInstant(scheduledAt, timezone).toISOString()
      const fingerprint = JSON.stringify({ values, dueAt, attachments: attachments.map(({ id }) => id) })
      if (scheduleAttempt.current?.fingerprint !== fingerprint) {
        const saved = await ensureDraft(values, current)
        if (!saved || !current()) return
        scheduleAttempt.current = {
          fingerprint,
          data: {
            inboxId: values.inboxId,
            draftId: saved.id,
            revision: saved.revision,
            idempotencyKey: crypto.randomUUID(),
            scheduledAt: dueAt,
          },
        }
      }
      await scheduleDraft({ data: scheduleAttempt.current.data })
      if (!current()) return
      notify(t('inbox.scheduledToast'), 'success')
      onSuccess('schedule', form.state.values.inboxId)
      onOpenChange(false)
    })
  }

  async function handleAttachFile(file: File | undefined) {
    if (!file || busy) return
    return runOperation('upload', async current => {
      const saved = await ensureDraft(form.state.values, current)
      if (!saved || !current()) return
      const data = new FormData()
      data.append('inboxId', form.state.values.inboxId)
      data.append('draftId', saved.id)
      data.append('file', file)
      const uploaded = await uploadDraftAttachment({ data })
      if (!current()) return
      setDraftState({ id: saved.id, revision: uploaded.revision })
      const { attachment } = uploaded
      if (attachment) setAttachments((prev) => [...prev, attachment])
    })
  }

  async function handleRemoveAttachment(attachmentId: string) {
    return runOperation(attachmentId, async current => {
      const removed = await deleteDraftAttachment({ data: { inboxId: form.state.values.inboxId, attachmentId } })
      if (!current()) return
      if (draftState && typeof removed.revision === 'number') {
        setDraftState({ id: draftState.id, revision: removed.revision })
      }
      setAttachments((prev) => prev.filter((a) => a.id !== attachmentId))
    })
  }

  const headerIcon = mode.kind === 'reply' ? Reply : mode.kind === 'forward' ? Forward : Send
  const title =
    mode.kind === 'reply'
      ? t('inbox.replyTitle')
      : mode.kind === 'forward'
        ? t('inbox.forwardTitle')
        : t('inbox.composeTitle')

  return (
    <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next) }}>
      <DialogContent padded={false} className="max-w-2xl" fallbackFocusRef={mobileMenuButton}>
        <DialogHeader
          className="border-b px-6 py-4"
          icon={<TintedIcon icon={headerIcon} tone="primary" />}
        >
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t('inbox.fromInbox')}</DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(e) => {
            e.preventDefault()
            void form.handleSubmit()
          }}
          className="flex flex-col min-h-0 flex-1"
        >
          <DialogBody className="space-y-4">
            <form.Field name="inboxId">
              {(field) => (
                <div className="space-y-1.5">
                  <Label>{t('inbox.fromInbox')}</Label>
                  <Select
                    value={field.state.value}
                    onValueChange={field.handleChange}
                    disabled={mode.kind !== 'new' || !!draftState || busy}
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {inboxes.map((inbox) => (
                        <SelectItem key={inbox.id} value={inbox.id}>
                          {inbox.displayName ? `${inbox.displayName} <${inbox.email}>` : inbox.email}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </form.Field>

            {mode.kind !== 'reply' && (
              <div className="space-y-3">
                <form.Field name="to">
                  {(field) => (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <Label htmlFor="compose-to">{t('inbox.to')}</Label>
                        <button
                          type="button"
                          aria-expanded={showCcBcc}
                          onClick={() => setShowCcBcc((v) => !v)}
                          className="rounded-sm text-2xs font-medium text-primary hover:underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {t('inbox.addCcBcc')}
                        </button>
                      </div>
                      <Input
                        id="compose-to"
                        value={field.state.value}
                        onChange={(e) => field.handleChange(e.target.value)}
                        placeholder={t('inbox.toPlaceholder')}
                        required
                      />
                    </div>
                  )}
                </form.Field>

                {showCcBcc && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <form.Field name="cc">
                      {(field) => (
                        <div className="space-y-1.5">
                          <Label htmlFor="compose-cc">{t('inbox.cc')}</Label>
                          <Input
                            id="compose-cc"
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                            placeholder={t('inbox.ccPlaceholder')}
                          />
                        </div>
                      )}
                    </form.Field>
                    <form.Field name="bcc">
                      {(field) => (
                        <div className="space-y-1.5">
                          <Label htmlFor="compose-bcc">{t('inbox.bcc')}</Label>
                          <Input
                            id="compose-bcc"
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                            placeholder={t('inbox.bccPlaceholder')}
                          />
                        </div>
                      )}
                    </form.Field>
                  </div>
                )}
              </div>
            )}

            <form.Field name="subject">
              {(field) => (
                <div className="space-y-1.5">
                  <Label htmlFor="compose-subject">{t('inbox.subjectPlaceholder')}</Label>
                  <Input
                    id="compose-subject"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                    placeholder={t('inbox.subjectPlaceholder')}
                    className="font-medium"
                  />
                </div>
              )}
            </form.Field>

            <Tabs value={bodyTab} onValueChange={(v) => setBodyTab(v as 'plain' | 'html')}>
              <TabsList>
                <TabsTrigger value="plain">
                  <FileText className="size-3.5" />
                  <span>{t('inbox.plainMode')}</span>
                </TabsTrigger>
                <TabsTrigger value="html">
                  <Code2 className="size-3.5" />
                  <span>{t('inbox.htmlMode')}</span>
                </TabsTrigger>
              </TabsList>
              <TabsContent value="plain">
                <form.Field name="textBody">
                  {(field) => (
                    <Textarea
                      rows={7}
                      value={field.state.value}
                      onChange={(e) => field.handleChange(e.target.value)}
                      placeholder={t('inbox.bodyPlaceholder')}
                    />
                  )}
                </form.Field>
              </TabsContent>
              <TabsContent value="html">
                <form.Field name="htmlBody">
                  {(field) => (
                    <Textarea
                      rows={7}
                      className="font-mono text-xs"
                      value={field.state.value}
                      onChange={(e) => field.handleChange(e.target.value)}
                      placeholder="<p>Hello...</p>"
                    />
                  )}
                </form.Field>
              </TabsContent>
            </Tabs>

            {/* Attachments Bar */}
            <div className="rounded-lg border border-dashed bg-muted/50 px-3.5 py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground inline-flex items-center gap-1.5">
                  <Paperclip className="size-3.5" />
                  <span>{t('inbox.attachments')}</span>
                </span>
                <label className="inline-flex items-center gap-1.5 rounded-md border border-input bg-card px-2.5 py-1 text-xs font-medium text-foreground shadow-xs hover:bg-muted cursor-pointer transition-colors focus-within:ring-2 focus-within:ring-ring">
                  {pending === 'upload' ? <Loader2 className="size-3 animate-spin" /> : <Paperclip className="size-3" />}
                  <span>{t('inbox.uploadAttachment')}</span>
                  <input
                    type="file"
                    className="sr-only"
                    disabled={busy}
                    onChange={(e) => {
                      void handleAttachFile(e.target.files?.[0])
                      e.target.value = ''
                    }}
                  />
                </label>
              </div>
              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {attachments.map((att) => (
                    <div
                      key={att.id}
                      className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1 text-xs"
                    >
                      <span className="truncate max-w-44 font-medium">{att.filename ?? att.id}</span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleRemoveAttachment(att.id)}
                        className="text-muted-foreground hover:text-destructive cursor-pointer"
                        aria-label={t('common.remove')}
                      >
                        {pending === att.id ? <Loader2 className="size-3 animate-spin" /> : <Trash2 className="size-3" />}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Schedule Send Drawer */}
            {showSchedule && (
              <div className="rounded-lg border border-primary/30 bg-accent/50 p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="schedule-time" className="inline-flex items-center gap-1.5 text-accent-foreground">
                    <CalendarClock className="size-3.5" />
                    <span>{t('inbox.scheduledFor')}</span>
                    <span className="text-xs font-normal text-muted-foreground">{timezone}</span>
                  </Label>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 text-2xs px-2"
                      onClick={() => setScheduledAt(inOneHour(new Date(), timezone))}
                    >
                      {t('inbox.scheduleIn1Hour')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 text-2xs px-2"
                      onClick={() => setScheduledAt({ local: tomorrowAtNine(new Date(), timezone) })}
                    >
                      {t('inbox.scheduleTomorrow')}
                    </Button>
                  </div>
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <Input
                    id="schedule-time"
                    type="datetime-local"
                    value={scheduledAt.local}
                    onChange={(e) => setScheduledAt({ local: e.target.value })}
                    className="flex-1"
                  />
                  <Button size="sm" onClick={handleSchedule} loading={pending === 'schedule'} disabled={busy || !scheduledAt.local}>
                    <Clock className="size-3.5" />
                    <span>{t('inbox.scheduleSend')}</span>
                  </Button>
                </div>
              </div>
            )}
          </DialogBody>

          <DialogFooter className="border-t bg-muted/40 px-6 py-3.5">
            <div className="flex flex-wrap items-center justify-between w-full gap-2">
              <div className="flex items-center gap-1.5">
                {mode.kind !== 'reply' && mode.kind !== 'forward' && (
                  <>
                    <Button variant="outline" size="sm" onClick={handleSaveDraft} loading={pending === 'draft'} disabled={busy}>
                      <Save className="size-3.5" />
                      <span>{t('inbox.saveDraft')}</span>
                    </Button>
                    <Button
                      variant={showSchedule ? 'secondary' : 'ghost'}
                      size="sm"
                      aria-expanded={showSchedule}
                      onClick={() => setShowSchedule((s) => !s)}
                      disabled={busy}
                    >
                      <Clock className="size-3.5" />
                      <span>{t('inbox.scheduleSend')}</span>
                    </Button>
                  </>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
                  {t('common.cancel')}
                </Button>
                <Button type="submit" size="sm" loading={pending === 'send'} disabled={busy}>
                  <Send className="size-3.5" />
                  <span>{t('inbox.sendNow')}</span>
                </Button>
              </div>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
