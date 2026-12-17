import type { DomainSetupView, ServiceLink } from '@openagentinbox/core'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Plus } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ConnectAccountCard, SetupModeChoice } from '@/components/mail-onboarding'
import { ProviderCreateForm } from '@/components/provider-create-form'
import { errorText, ProviderChooserGrid } from '@/components/provider-setup'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { providersOptions } from '@/lib/queries/mail'
import { linkDomainServices } from '@/server/domains.functions'

type Connection = DomainSetupView['connections'][number]
type Role = ServiceLink['role']
type Selection = Record<Role, string | null>

export function selectConnectedAccount(previous: Selection, role: Role, account: Pick<Connection, 'id' | 'capabilities'>): Selection {
  return account.capabilities[role] ? { ...previous, [role]: account.id } : previous
}

export function serviceLinkInput(selection: Selection, manual: boolean) {
  return { providerId: selection.receive, sendProviderId: selection.send, manual }
}

export function ServiceChoice({ role, connections, selection, onSelect, onConnect, disabled }: {
  role: Role
  connections: Connection[]
  selection: Selection
  onSelect: (id: string | null) => void
  onConnect: () => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const id = useId()
  const otherId = selection[role === 'receive' ? 'send' : 'receive']
  const selected = selection[role]
  const options = connections.filter(c => c.enabled && c.capabilities[role])
  const unavailable = selected && !options.some(c => c.id === selected)
  const current = connections.find(c => c.id === selected)
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t(`domains.services.${role}`)}</Label>
      <Select disabled={disabled} value={selected ?? '__none__'} onValueChange={value => onSelect(value === '__none__' ? null : value)}>
        <SelectTrigger id={id} className="text-left">
          <SelectValue>{current?.name ?? t('domains.services.none')}</SelectValue>
        </SelectTrigger>
        <SelectContent className="max-w-[calc(100vw-3rem)] [overflow-wrap:anywhere]">
          <SelectItem value="__none__">{t('domains.services.none')}</SelectItem>
          {unavailable && current && <SelectItem value={current.id} disabled>{current.name}</SelectItem>}
          {options.map(account => (
            <SelectItem key={account.id} value={account.id}>
              {account.id === otherId
                ? t(role === 'send' ? 'domains.services.sameReceive' : 'domains.services.sameSend', { name: account.name })
                : account.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {unavailable && <p className="text-xs text-warning-soft-foreground">{t('domains.services.turnedOff')}</p>}
      <Button variant="link" size="sm" disabled={disabled} className="h-auto p-0" onClick={onConnect}>
        <Plus className="size-3" />{t('domains.services.addProvider')}
      </Button>
    </div>
  )
}

/** Keep both roles explicit, including an intentionally unlinked direction. */
export function DomainAccountPicker({ view, role, onSaved, onClose }: {
  view: DomainSetupView
  role: Role
  onSaved: (next: DomainSetupView) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const { organizationId, id: domainId, name, receiveProviderId, sendProviderId } = view.domain
  const [selection, setSelection] = useState<Selection>({ receive: receiveProviderId, send: sendProviderId })
  const [manualChoice, setManual] = useState(view.manual ?? false)
  const [connecting, setConnecting] = useState<Role>()
  const [driver, setDriver] = useState<Connection['driver']>()
  const [added, setAdded] = useState<Connection[]>([])
  const connections = [...added, ...view.connections.filter(c => !added.some(a => a.id === c.id))]
  const cloudflare = connections.some(c => c.driver === 'cloudflare' && (c.id === selection.receive || c.id === selection.send))
  const manual = !cloudflare && manualChoice
  const receiving = connections.find(c => c.id === selection.receive)
  const movesMail = receiving && view.mailHost && view.mailHost.id !== receiving.driver && selection.receive !== receiveProviderId
  const roles: Role[] = role === 'send' ? ['send', 'receive'] : ['receive', 'send']
  const invalid = roles.find(r => selection[r] && !connections.some(c => c.id === selection[r] && c.enabled && c.capabilities[r]))
  const unchanged = selection.receive === receiveProviderId && selection.send === sendProviderId && manual === Boolean(view.manual)
  const save = useMutation({
    mutationFn: () => linkDomainServices({ data: { organizationId, domainId, input: serviceLinkInput(selection, manual) } }),
    onSuccess: onSaved,
  })

  function connected(account: Omit<Connection, 'enabled'> | null) {
    if (!connecting || !account) return
    setAdded(previous => [{ ...account, enabled: true }, ...previous.filter(c => c.id !== account.id)])
    setSelection(previous => selectConnectedAccount(previous, connecting, account))
    void queryClient.invalidateQueries({ queryKey: providersOptions(organizationId).queryKey })
    setConnecting(undefined)
    setDriver(undefined)
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !save.isPending) onClose() }}>
      <DialogContent padded={false} className="max-w-xl">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle>{t(connecting ? 'domains.services.addProvider' : 'domains.services.changeServices')}</DialogTitle>
          <DialogDescription className="break-all">{name}</DialogDescription>
        </DialogHeader>
        {connecting && driver && driver !== 'cloudflare' && manual ? (
          <ProviderCreateForm organizationId={organizationId} driver={driver} onCreated={connected} onCancel={() => setDriver(undefined)} />
        ) : connecting ? (
          <>
            <DialogBody>
              {driver ? (
                <ConnectAccountCard organizationId={organizationId} driver={driver} domain={name}
                  roles={{ receive: connecting === 'receive', send: connecting === 'send' }} onConnected={connected} />
              ) : <ProviderChooserGrid onChoose={setDriver} />}
            </DialogBody>
            <DialogFooter className="border-t px-6 py-3">
              <Button variant="outline" size="sm" onClick={() => driver ? setDriver(undefined) : setConnecting(undefined)}>
                {t('common.back')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogBody>
              {roles.map(r => (
                <ServiceChoice key={r} role={r} connections={connections} selection={selection} disabled={save.isPending}
                  onSelect={id => setSelection(current => ({ ...current, [r]: id }))} onConnect={() => setConnecting(r)} />
              ))}
              <SetupModeChoice cloudflare={cloudflare} manual={manual} onChange={setManual} disabled={save.isPending} />
              {movesMail && view.mailHost && (
                <Alert variant="warning">
                  <AlertTriangle />
                  <AlertDescription>{t('domains.services.movesMail', { domain: name, host: view.mailHost.name })}</AlertDescription>
                </Alert>
              )}
              {invalid && <p role="alert" className="text-xs text-destructive">
                {t(invalid === 'receive' ? 'domains.services.noReceiveProvider' : 'domains.services.noSendProvider')}
              </p>}
              {save.isError && <p role="alert" className="text-xs text-destructive">{errorText(save.error, t('common.unexpectedError'))}</p>}
            </DialogBody>
            <DialogFooter className="border-t px-6 py-3">
              <Button size="sm" variant="ghost" disabled={save.isPending} onClick={onClose}>{t('common.cancel')}</Button>
              <Button size="sm" disabled={!!invalid || unchanged} loading={save.isPending} onClick={() => save.mutate()}>{t('common.save')}</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
