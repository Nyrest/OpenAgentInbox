import type { InboxFilterCriteria } from '@openagentinbox/core'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ListFilter, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/toast'
import { cn } from '@/lib/utils'
import { deleteInboxFilter, listInboxFilters, saveInboxFilter } from '@/server/inbox-filters.functions'

export type InboxFiltersProps = {
  organizationId: string | null
  criteria: InboxFilterCriteria
  onApply: (criteria: InboxFilterCriteria) => void
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled?: boolean
}

type SavedFilter = Awaited<ReturnType<typeof saveInboxFilter>>
type ReadStatus = 'any' | 'read' | 'unread'
type Draft = {
  from: string
  to: string
  subject: string
  readStatus: ReadStatus
  starred?: boolean
  hasAttachments?: boolean
}

const ADDRESS_MAX = 320
const SUBJECT_MAX = 200
const NAME_MAX = 80

export const inboxFiltersQueryKey = (organizationId: string | null) => ['inbox-filters', organizationId] as const

function toDraft(criteria: InboxFilterCriteria): Draft {
  return {
    from: criteria.from ?? '',
    to: criteria.to ?? '',
    subject: criteria.subject ?? '',
    readStatus: criteria.unread === undefined ? 'any' : criteria.unread ? 'unread' : 'read',
    starred: criteria.starred,
    hasAttachments: criteria.hasAttachments,
  }
}

/** Builds criteria containing only the conditions the user actually set; all of them are ANDed by the server. */
function toCriteria(draft: Draft): InboxFilterCriteria {
  const criteria: InboxFilterCriteria = {}
  const from = draft.from.trim().slice(0, ADDRESS_MAX)
  const to = draft.to.trim().slice(0, ADDRESS_MAX)
  const subject = draft.subject.trim().slice(0, SUBJECT_MAX)
  if (from) criteria.from = from
  if (to) criteria.to = to
  if (subject) criteria.subject = subject
  if (draft.readStatus !== 'any') criteria.unread = draft.readStatus === 'unread'
  if (draft.starred !== undefined) criteria.starred = draft.starred
  if (draft.hasAttachments !== undefined) criteria.hasAttachments = draft.hasAttachments
  return criteria
}

const CRITERIA_KEYS = ['from', 'to', 'subject', 'unread', 'starred', 'hasAttachments'] as const

function hasCriteria(criteria: InboxFilterCriteria): boolean {
  return CRITERIA_KEYS.some((key) => criteria[key] !== undefined)
}

function sameCriteria(a: InboxFilterCriteria, b: InboxFilterCriteria): boolean {
  return CRITERIA_KEYS.every((key) => a[key] === b[key])
}

const EMPTY_DRAFT = toDraft({})

export function InboxFilters({ organizationId, criteria, onApply, open, onOpenChange, disabled = false }: InboxFiltersProps) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const queryClient = useQueryClient()
  const ids = useId()
  const fieldId = (name: string) => `${ids}-${name}`
  const fromRef = useRef<HTMLInputElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)

  const [draft, setDraft] = useState<Draft>(() => toDraft(criteria))
  const [editingId, setEditingId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [errors, setErrors] = useState<{ name?: 'missingName' | 'duplicateName'; criteria?: boolean }>({})
  const [confirmingId, setConfirmingId] = useState<string | null>(null)

  const queryKey = inboxFiltersQueryKey(organizationId)
  const filterOptions = {
    queryKey,
    queryFn: () => listInboxFilters({ data: { organizationId: organizationId! } }),
  }
  const filtersQuery = useQuery({ ...filterOptions, enabled: open && Boolean(organizationId) })
  function prefetchFilters() {
    if (organizationId) void queryClient.prefetchQuery(filterOptions)
  }
  const savedFilters = filtersQuery.data ?? []

  const saveMutation = useMutation({
    mutationFn: (input: { id?: string; name: string; criteria: InboxFilterCriteria }) =>
      saveInboxFilter({ data: { organizationId: organizationId!, ...input } }),
    onSuccess: (saved) => {
      queryClient.setQueryData<SavedFilter[]>(queryKey, (current) => {
        const others = (current ?? []).filter((filter) => filter.id !== saved.id)
        return [...others, saved].sort((a, b) => a.name.localeCompare(b.name))
      })
      void queryClient.invalidateQueries({ queryKey })
      setEditingId(saved.id)
      setName(saved.name)
      notify(t('common.savedSuccessfully'), 'success')
    },
    onError: () => notify(t('common.unexpectedError'), 'error'),
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteInboxFilter({ data: { organizationId: organizationId!, id } }),
    onSuccess: (_result, id) => {
      queryClient.setQueryData<SavedFilter[]>(queryKey, (current) => current?.filter((filter) => filter.id !== id))
      void queryClient.invalidateQueries({ queryKey })
      setConfirmingId(null)
      if (editingId === id) {
        setEditingId(null)
        setName('')
      }
      notify(t('common.deletedSuccessfully'), 'success')
    },
    onError: () => notify(t('common.unexpectedError'), 'error'),
  })

  const draftCriteria = toCriteria(draft)
  const draftHasCriteria = hasCriteria(draftCriteria)
  const activeHasCriteria = hasCriteria(criteria)
  const canUseSaved = Boolean(organizationId) && !disabled
  const busy = saveMutation.isPending || deleteMutation.isPending

  function updateDraft(patch: Partial<Draft>) {
    setDraft((current) => ({ ...current, ...patch }))
    if (errors.criteria) setErrors((current) => ({ ...current, criteria: false }))
  }

  function apply(next: InboxFilterCriteria) {
    onApply(next)
    onOpenChange(false)
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (disabled) return
    apply(draftCriteria)
  }

  function handleClear() {
    setDraft(EMPTY_DRAFT)
    setEditingId(null)
    setName('')
    setErrors({})
    apply({})
  }

  function startNew() {
    setDraft(EMPTY_DRAFT)
    setEditingId(null)
    setName('')
    setErrors({})
    setConfirmingId(null)
    fromRef.current?.focus()
  }

  function startEdit(filter: SavedFilter) {
    setDraft(toDraft(filter.criteria))
    setEditingId(filter.id)
    setName(filter.name)
    setErrors({})
    setConfirmingId(null)
    nameRef.current?.focus()
  }

  function handleSave() {
    if (!canUseSaved || busy) return
    const trimmedName = name.trim()
    const duplicate = savedFilters.some((filter) => filter.id !== editingId && filter.name.toLowerCase() === trimmedName.toLowerCase())
    const nextErrors = {
      name: !trimmedName ? 'missingName' as const : duplicate ? 'duplicateName' as const : undefined,
      criteria: !draftHasCriteria,
    }
    setErrors(nextErrors)
    if (nextErrors.name) {
      nameRef.current?.focus()
      return
    }
    if (nextErrors.criteria) {
      fromRef.current?.focus()
      return
    }
    saveMutation.mutate({
      ...(editingId ? { id: editingId } : {}),
      name: trimmedName.slice(0, NAME_MAX),
      criteria: draftCriteria,
    })
  }

  function handleNameKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      handleSave()
    }
  }

  const errorId = fieldId('criteria-error')
  const nameErrorId = fieldId('name-error')

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (next) {
        setDraft(toDraft(criteria))
        setEditingId(null)
        setName('')
        setErrors({})
        setConfirmingId(null)
      }
      onOpenChange(next)
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant={activeHasCriteria ? 'secondary' : 'outline'} size="sm" className="h-9 shrink-0"
          onMouseEnter={prefetchFilters} onFocus={prefetchFilters}
          disabled={disabled} aria-label={activeHasCriteria ? t('inbox.filters.active') : undefined}>
          <ListFilter className="size-4" aria-hidden="true" />
          {t('inbox.filters.title')}
          {activeHasCriteria && <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />}
        </Button>
      </DialogTrigger>
      <DialogContent
        padded={false}
        aria-describedby={undefined}
        style={{ maxWidth: '48rem' }}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          fromRef.current?.focus()
        }}
        onEscapeKeyDown={(event) => {
          // Escape first backs out of a pending delete confirmation before closing the dialog.
          if (confirmingId) {
            event.preventDefault()
            setConfirmingId(null)
          }
        }}
      >
        <div className="border-b px-5 py-4 sm:px-6">
          <DialogHeader
            icon={
              <span className="flex size-8 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <ListFilter className="size-4" aria-hidden="true" />
              </span>
            }
          >
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle>{editingId ? t('inbox.filters.edit') : t('inbox.filters.title')}</DialogTitle>
              {activeHasCriteria && (
                <Badge variant="info">
                  <Check aria-hidden="true" />
                  {t('inbox.filters.active')}
                </Badge>
              )}
            </div>
          </DialogHeader>
        </div>

        <form
          onSubmit={handleSubmit}
          noValidate
          className="flex min-h-0 flex-1 flex-col"
          aria-busy={busy || undefined}
        >
          <div className="grid min-h-0 flex-1 overflow-y-auto md:grid-cols-[15rem_minmax(0,1fr)]">
            {organizationId && (
              <SavedFiltersPane
                filters={savedFilters}
                loading={filtersQuery.isPending}
                failed={filtersQuery.isError}
                retrying={filtersQuery.isFetching}
                onRetry={() => void filtersQuery.refetch()}
                activeCriteria={criteria}
                editingId={editingId}
                confirmingId={confirmingId}
                deletingId={deleteMutation.isPending ? deleteMutation.variables : null}
                disabled={!canUseSaved || busy}
                onApply={(filter) => apply(filter.criteria)}
                onEdit={startEdit}
                onNew={startNew}
                onRequestDelete={setConfirmingId}
                onCancelDelete={() => setConfirmingId(null)}
                onConfirmDelete={(id) => deleteMutation.mutate(id)}
              />
            )}

            <div className={cn('space-y-5 px-5 py-5 sm:px-6', !organizationId && 'md:col-span-2')}>
              <fieldset disabled={disabled || busy} className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={fieldId('from')}>{t('inbox.filters.from')}</Label>
                    <Input
                      ref={fromRef}
                      id={fieldId('from')}
                      type="text"
                      inputMode="email"
                      autoComplete="off"
                      maxLength={ADDRESS_MAX}
                      value={draft.from}
                      onChange={(event) => updateDraft({ from: event.target.value })}
                      aria-invalid={errors.criteria || undefined}
                      aria-describedby={errors.criteria ? errorId : undefined}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={fieldId('to')}>{t('inbox.filters.to')}</Label>
                    <Input
                      id={fieldId('to')}
                      type="text"
                      inputMode="email"
                      autoComplete="off"
                      maxLength={ADDRESS_MAX}
                      value={draft.to}
                      onChange={(event) => updateDraft({ to: event.target.value })}
                      aria-invalid={errors.criteria || undefined}
                      aria-describedby={errors.criteria ? errorId : undefined}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={fieldId('subject')}>{t('inbox.filters.subject')}</Label>
                  <Input
                    id={fieldId('subject')}
                    type="text"
                    autoComplete="off"
                    maxLength={SUBJECT_MAX}
                    value={draft.subject}
                    onChange={(event) => updateDraft({ subject: event.target.value })}
                    aria-invalid={errors.criteria || undefined}
                    aria-describedby={errors.criteria ? errorId : undefined}
                  />
                </div>

                <div className="grid gap-3 sm:grid-cols-3 sm:items-end">
                  <div className="space-y-1.5">
                    <Label htmlFor={fieldId('read-status')}>{t('inbox.filters.readStatus')}</Label>
                    <Select
                      value={draft.readStatus}
                      onValueChange={(value) => updateDraft({ readStatus: value as ReadStatus })}
                      disabled={disabled || busy}
                    >
                      <SelectTrigger id={fieldId('read-status')} className="w-full min-w-0">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="any">{t('inbox.filters.anyReadStatus')}</SelectItem>
                        <SelectItem value="unread">{t('inbox.filters.unread')}</SelectItem>
                        <SelectItem value="read">{t('inbox.filters.read')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <BooleanCriterion id={fieldId('starred')} label={t('inbox.filters.starred')}
                    options={[t('inbox.filters.any'), t('inbox.filters.starred'), t('inbox.filters.unstarred')]}
                    value={draft.starred} disabled={disabled || busy} onChange={(starred) => updateDraft({ starred })} />
                  <BooleanCriterion id={fieldId('attachments')} label={t('inbox.attachments')}
                    options={[t('inbox.filters.any'), t('inbox.filters.hasAttachments'), t('inbox.filters.withoutAttachments')]}
                    value={draft.hasAttachments} disabled={disabled || busy} onChange={(hasAttachments) => updateDraft({ hasAttachments })} />
                </div>

                {errors.criteria && (
                  <p id={errorId} role="alert" className="text-xs text-destructive">
                    {t('inbox.filters.missingCriteria')}
                  </p>
                )}
              </fieldset>

              {organizationId && (
                <fieldset disabled={!canUseSaved || busy} className="space-y-1.5 rounded-lg border bg-muted/30 p-3 sm:p-4">
                  <Label htmlFor={fieldId('name')}>{t('inbox.filters.name')}</Label>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      ref={nameRef}
                      id={fieldId('name')}
                      type="text"
                      autoComplete="off"
                      maxLength={NAME_MAX}
                      value={name}
                      onChange={(event) => {
                        setName(event.target.value)
                        if (errors.name) setErrors((current) => ({ ...current, name: undefined }))
                      }}
                      onKeyDown={handleNameKeyDown}
                      aria-invalid={Boolean(errors.name) || undefined}
                      aria-describedby={errors.name ? nameErrorId : undefined}
                      className="sm:flex-1"
                    />
                    <Button type="button" variant="outline" onClick={handleSave} loading={saveMutation.isPending} disabled={!canUseSaved || busy}>
                      {t('inbox.filters.save')}
                    </Button>
                  </div>
                  {errors.name && (
                    <p id={nameErrorId} role="alert" className="text-xs text-destructive">
                      {t(`inbox.filters.${errors.name}`)}
                    </p>
                  )}
                </fieldset>
              )}
            </div>
          </div>

          <DialogFooter className="border-t px-5 py-4 sm:justify-between sm:px-6">
            <Button
              type="button"
              variant="ghost"
              onClick={handleClear}
              disabled={disabled || busy || (!activeHasCriteria && !draftHasCriteria)}
            >
              {t('inbox.filters.clear')}
            </Button>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={disabled || busy}>
                {t('inbox.filters.apply')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function BooleanCriterion({ id, label, options, value, disabled, onChange }: {
  id: string
  label: string
  options: [string, string, string]
  value: boolean | undefined
  disabled: boolean
  onChange: (value: boolean | undefined) => void
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select disabled={disabled} value={value === undefined ? 'any' : value ? 'yes' : 'no'}
        onValueChange={(next) => onChange(next === 'any' ? undefined : next === 'yes')}>
        <SelectTrigger id={id} className="w-full min-w-0"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="any">{options[0]}</SelectItem>
          <SelectItem value="yes">{options[1]}</SelectItem>
          <SelectItem value="no">{options[2]}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}

function SavedFiltersPane({
  filters,
  loading,
  failed,
  retrying,
  onRetry,
  activeCriteria,
  editingId,
  confirmingId,
  deletingId,
  disabled,
  onApply,
  onEdit,
  onNew,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  filters: SavedFilter[]
  loading: boolean
  failed: boolean
  retrying: boolean
  onRetry: () => void
  activeCriteria: InboxFilterCriteria
  editingId: string | null
  confirmingId: string | null
  deletingId: string | null | undefined
  disabled: boolean
  onApply: (filter: SavedFilter) => void
  onEdit: (filter: SavedFilter) => void
  onNew: () => void
  onRequestDelete: (id: string) => void
  onCancelDelete: () => void
  onConfirmDelete: (id: string) => void
}) {
  const { t } = useTranslation()
  const headingId = useId()
  const activeHasCriteria = hasCriteria(activeCriteria)

  // When a delete confirmation is dismissed, return focus to that row's delete button.
  const previousConfirmingId = useRef(confirmingId)
  useEffect(() => {
    const previous = previousConfirmingId.current
    previousConfirmingId.current = confirmingId
    if (previous && !confirmingId) document.getElementById(`${headingId}-${previous}-delete`)?.focus()
  }, [confirmingId, headingId])

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-2 border-b bg-muted/20 px-3 py-4 md:border-r md:border-b-0"
    >
      <div className="flex items-center justify-between gap-2 px-2">
        <h3 id={headingId} className="text-xs font-medium text-muted-foreground">
          {t('inbox.filters.saved')}
        </h3>
        <Button type="button" variant="ghost" size="sm" className="-mr-1 h-7 px-2" onClick={onNew} disabled={disabled}>
          <Plus className="size-3.5" aria-hidden="true" />
          {t('inbox.filters.add')}
        </Button>
      </div>

      {loading ? (
        <div className="space-y-1.5 px-1" aria-busy="true">
          <span className="sr-only">{t('common.loading')}</span>
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-4/5" />
          <Skeleton className="h-8 w-3/5" />
        </div>
      ) : failed ? (
        <Alert variant="destructive" className="mx-1 w-auto">
          <AlertDescription className="flex flex-col items-start gap-2">
            <span>{t('common.unexpectedError')}</span>
            <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
              <RefreshCw className={cn('size-3.5', retrying && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />
              {t('common.retry')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        filters.length > 0 && (
          <ul className="max-h-48 space-y-0.5 overflow-y-auto md:max-h-none">
            {filters.map((filter) => {
              const rowNameId = `${headingId}-${filter.id}`
              const isActive = activeHasCriteria && sameCriteria(filter.criteria, activeCriteria)
              const isEditing = editingId === filter.id
              const isDeleting = deletingId === filter.id

              if (confirmingId === filter.id) {
                return (
                  <li key={filter.id} className="rounded-md border border-destructive-border bg-destructive-soft p-2.5">
                    <p className="text-xs text-destructive-soft-foreground break-words" role="alert">
                      {t('inbox.filters.confirmDelete', { name: filter.name })}
                    </p>
                    <div className="mt-2 flex justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7"
                        onClick={onCancelDelete}
                        disabled={isDeleting}
                        autoFocus
                      >
                        {t('common.cancel')}
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="h-7"
                        onClick={() => onConfirmDelete(filter.id)}
                        loading={isDeleting}
                      >
                        {t('common.delete')}
                      </Button>
                    </div>
                  </li>
                )
              }

              return (
                <li
                  key={filter.id}
                  className={cn(
                    'group flex items-center gap-0.5 rounded-md pr-1 transition-colors hover:bg-muted focus-within:bg-muted',
                    isEditing && 'bg-muted',
                  )}
                >
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() => onApply(filter)}
                    disabled={disabled}
                    aria-current={isEditing ? 'true' : undefined}
                    title={t('inbox.filters.apply')}
                  >
                    <span id={rowNameId} className={cn('truncate', isActive && 'font-medium text-foreground')}>
                      {filter.name}
                    </span>
                    {isActive && (
                      <Badge variant="info" className="px-1.5">
                        {t('common.active')}
                      </Badge>
                    )}
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7"
                    onClick={() => onEdit(filter)}
                    disabled={disabled}
                    aria-label={t('inbox.filters.edit')}
                    aria-describedby={rowNameId}
                    title={t('inbox.filters.edit')}
                  >
                    <Pencil className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    id={`${rowNameId}-delete`}
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 hover:text-destructive"
                    onClick={() => onRequestDelete(filter.id)}
                    disabled={disabled}
                    aria-label={t('inbox.filters.delete')}
                    aria-describedby={rowNameId}
                    title={t('inbox.filters.delete')}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </li>
              )
            })}
          </ul>
        )
      )}
    </section>
  )
}
