import { useForm } from '@tanstack/react-form'
import { Clock, Paperclip, Save, Send, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  Dialog,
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
    }

type InboxOption = { id: string; email: string; displayName: string | null }
type UploadedPart = { id: string; filename: string | null; sizeBytes: number }

function parseAddresses(raw: string): { address: string }[] {
  return raw
    .split(/[,\n;]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((address) => ({ address }))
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
  onSuccess: () => void
}) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const [bodyTab, setBodyTab] = useState<'plain' | 'html'>('plain')
  const [showSchedule, setShowSchedule] = useState(false)
  const [scheduledAt, setScheduledAt] = useState('')
  const [draftState, setDraftState] = useState<{ id: string; revision: number } | null>(null)
  const [attachments, setAttachments] = useState<UploadedPart[]>([])
  const [busy, setBusy] = useState(false)

  const initialInboxId =
    mode.kind === 'new' ? (mode.defaultInboxId ?? inboxes[0]?.id ?? '') : mode.inboxId

  const form = useForm({
    defaultValues: {
      inboxId: initialInboxId,
      to: mode.kind === 'draft' ? mode.to : '',
      cc: mode.kind === 'draft' ? mode.cc : '',
      bcc: mode.kind === 'draft' ? mode.bcc : '',
      subject:
        mode.kind === 'draft'
          ? mode.subject
          : mode.kind === 'reply'
            ? /^re:/i.test(mode.subject)
              ? mode.subject
              : `Re: ${mode.subject}`
            : mode.kind === 'forward'
              ? /^fwd:/i.test(mode.subject)
                ? mode.subject
                : `Fwd: ${mode.subject}`
              : '',
      textBody: mode.kind === 'draft' ? mode.textBody : '',
      htmlBody: mode.kind === 'draft' ? mode.htmlBody : '',
    },
    onSubmit: async ({ value }) => {
      await handleSendNow(value)
    },
  })

  useEffect(() => {
    if (!open) return
    setShowSchedule(false)
    setScheduledAt('')
    setAttachments([])
    if (mode.kind === 'draft') {
      setDraftState({ id: mode.draftId, revision: mode.revision })
    } else {
      setDraftState(null)
    }
    form.reset({
      inboxId: mode.kind === 'new' ? (mode.defaultInboxId ?? inboxes[0]?.id ?? '') : mode.inboxId,
      to: mode.kind === 'draft' ? mode.to : '',
      cc: mode.kind === 'draft' ? mode.cc : '',
      bcc: mode.kind === 'draft' ? mode.bcc : '',
      subject:
        mode.kind === 'draft'
          ? mode.subject
          : mode.kind === 'reply'
            ? /^re:/i.test(mode.subject)
              ? mode.subject
              : `Re: ${mode.subject}`
            : mode.kind === 'forward'
              ? /^fwd:/i.test(mode.subject)
                ? mode.subject
                : `Fwd: ${mode.subject}`
              : '',
      textBody: mode.kind === 'draft' ? mode.textBody : '',
      htmlBody: mode.kind === 'draft' ? mode.htmlBody : '',
    })
  }, [open, mode, inboxes])

  async function ensureDraft(values: typeof form.state.values) {
    const recipients = [
      ...parseAddresses(values.to).map((r) => ({ kind: 'to' as const, email: r.address })),
      ...parseAddresses(values.cc).map((r) => ({ kind: 'cc' as const, email: r.address })),
      ...parseAddresses(values.bcc).map((r) => ({ kind: 'bcc' as const, email: r.address })),
    ]
    if (!draftState) {
      const created = await createDraft({
        data: {
          inboxId: values.inboxId,
          recipients,
          subject: values.subject || undefined,
          textBody: values.textBody || null,
          htmlBody: values.htmlBody || null,
        },
      })
      const next = { id: created.id, revision: created.revision }
      setDraftState(next)
      return next
    }
    const updated = await updateDraft({
      data: {
        inboxId: values.inboxId,
        draftId: draftState.id,
        revision: draftState.revision,
        recipients,
        subject: values.subject || undefined,
        textBody: values.textBody || null,
        htmlBody: values.htmlBody || null,
      },
    })
    const next = { id: updated.id, revision: updated.revision }
    setDraftState(next)
    return next
  }

  async function handleSendNow(values: typeof form.state.values) {
    setBusy(true)
    try {
      const idempotencyKey = crypto.randomUUID()
      const common = {
        subject: values.subject || undefined,
        textBody: values.textBody || undefined,
        htmlBody: values.htmlBody || undefined,
        ...(draftState ? { draftId: draftState.id } : {}),
        ...(attachments.length > 0 ? { attachmentIds: attachments.map((a) => a.id) } : {}),
        idempotencyKey,
      }

      if (mode.kind === 'reply') {
        await replyToMessage({
          data: {
            inboxId: mode.inboxId,
            messageId: mode.messageId,
            replyAll: mode.replyAll,
            ...common,
          },
        })
      } else if (mode.kind === 'forward') {
        await forwardMessage({
          data: {
            inboxId: mode.inboxId,
            messageId: mode.messageId,
            to: parseAddresses(values.to),
            cc: parseAddresses(values.cc),
            bcc: parseAddresses(values.bcc),
            ...common,
          },
        })
      } else {
        await sendMessage({
          data: {
            inboxId: values.inboxId,
            to: parseAddresses(values.to),
            cc: parseAddresses(values.cc),
            bcc: parseAddresses(values.bcc),
            ...common,
          },
        })
      }
      notify(t('inbox.sentToast'), 'success')
      onSuccess()
      onOpenChange(false)
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleSaveDraft() {
    setBusy(true)
    try {
      await ensureDraft(form.state.values)
      notify(t('inbox.draftSavedToast'), 'success')
      onSuccess()
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleSchedule() {
    if (!scheduledAt) return
    setBusy(true)
    try {
      const saved = await ensureDraft(form.state.values)
      await scheduleDraft({
        data: {
          inboxId: form.state.values.inboxId,
          draftId: saved.id,
          revision: saved.revision,
          idempotencyKey: crypto.randomUUID(),
          scheduledAt: new Date(scheduledAt).toISOString(),
        },
      })
      notify(t('inbox.scheduledToast'), 'success')
      onSuccess()
      onOpenChange(false)
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleAttachFile(file: File | undefined) {
    if (!file) return
    setBusy(true)
    try {
      const saved = await ensureDraft(form.state.values)
      const data = new FormData()
      data.append('inboxId', form.state.values.inboxId)
      data.append('draftId', saved.id)
      data.append('file', file)
      const uploaded = await uploadDraftAttachment({ data })
      setDraftState({ id: saved.id, revision: uploaded.revision })
      if (uploaded.attachment) {
        setAttachments((prev) => [
          ...prev,
          { id: uploaded.attachment!.id, filename: uploaded.attachment!.filename, sizeBytes: uploaded.attachment!.sizeBytes },
        ])
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : t('common.unexpectedError'), 'error')
    } finally {
      setBusy(false)
    }
  }

  async function handleRemoveAttachment(attachmentId: string) {
    try {
      const removed = await deleteDraftAttachment({ data: { inboxId: form.state.values.inboxId, attachmentId } })
      if (draftState && typeof removed.revision === 'number') {
        setDraftState({ id: draftState.id, revision: removed.revision })
      }
      setAttachments((prev) => prev.filter((a) => a.id !== attachmentId))
    } catch {
      notify(t('common.unexpectedError'), 'error')
    }
  }

  const title =
    mode.kind === 'reply'
      ? t('inbox.replyTitle')
      : mode.kind === 'forward'
        ? t('inbox.forwardTitle')
        : t('inbox.composeTitle')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t('inbox.fromInbox')}</DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(e) => {
            e.preventDefault()
            void form.handleSubmit()
          }}
          className="space-y-3.5"
        >
          <form.Field name="inboxId">
            {(field) => (
              <div className="space-y-1">
                <Label>{t('inbox.fromInbox')}</Label>
                <Select
                  value={field.state.value}
                  onValueChange={field.handleChange}
                  disabled={mode.kind !== 'new'}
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
            <div className="grid gap-3 sm:grid-cols-2">
              <form.Field name="to">
                {(field) => (
                  <div className="space-y-1 sm:col-span-2">
                    <Label htmlFor="compose-to">{t('inbox.to')}</Label>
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
              <form.Field name="cc">
                {(field) => (
                  <div className="space-y-1">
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
                  <div className="space-y-1">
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

          <form.Field name="subject">
            {(field) => (
              <div className="space-y-1">
                <Label htmlFor="compose-subject">{t('inbox.subjectPlaceholder')}</Label>
                <Input
                  id="compose-subject"
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                  placeholder={t('inbox.subjectPlaceholder')}
                />
              </div>
            )}
          </form.Field>

          <Tabs value={bodyTab} onValueChange={(v) => setBodyTab(v as 'plain' | 'html')}>
            <TabsList>
              <TabsTrigger value="plain">{t('inbox.plainMode')}</TabsTrigger>
              <TabsTrigger value="html">{t('inbox.htmlMode')}</TabsTrigger>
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

          {/* Attachments */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label className="inline-flex items-center gap-1.5">
                <Paperclip className="size-3.5" />
                <span>{t('inbox.attachments')}</span>
              </Label>
              <label className="text-xs font-medium text-primary hover:underline cursor-pointer">
                <span>{t('inbox.uploadAttachment')}</span>
                <input
                  type="file"
                  className="sr-only"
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
                    className="inline-flex items-center gap-1.5 rounded-md border bg-muted/50 px-2.5 py-1 text-xs"
                  >
                    <span className="truncate max-w-44">{att.filename ?? att.id}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveAttachment(att.id)}
                      className="text-muted-foreground hover:text-destructive cursor-pointer"
                      aria-label={t('common.remove')}
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {showSchedule && (
            <div className="flex flex-col sm:flex-row sm:items-end gap-2 rounded-md border bg-muted/30 p-3">
              <div className="flex-1 space-y-1">
                <Label htmlFor="schedule-time">{t('inbox.scheduledFor')}</Label>
                <Input
                  id="schedule-time"
                  type="datetime-local"
                  value={scheduledAt}
                  onChange={(e) => setScheduledAt(e.target.value)}
                />
              </div>
              <Button size="sm" onClick={handleSchedule} disabled={busy || !scheduledAt}>
                <Clock className="size-3.5" />
                <span>{t('inbox.scheduleSend')}</span>
              </Button>
            </div>
          )}

          <DialogFooter className="pt-2">
            <div className="flex flex-wrap items-center justify-between w-full gap-2">
              <div className="flex items-center gap-1.5">
                {mode.kind !== 'reply' && mode.kind !== 'forward' && (
                  <>
                    <Button variant="outline" size="sm" onClick={handleSaveDraft} disabled={busy}>
                      <Save className="size-3.5" />
                      <span>{t('inbox.saveDraft')}</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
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
                <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                  {t('common.cancel')}
                </Button>
                <Button type="submit" size="sm" disabled={busy}>
                  <Send className="size-3.5" />
                  <span>{busy ? t('inbox.sending') : t('inbox.sendNow')}</span>
                </Button>
              </div>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
