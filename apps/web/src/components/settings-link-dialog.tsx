import { useTranslation } from 'react-i18next'
import { CopyButton } from '@/components/copy-button'
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

export function SettingsLinkDialog({ kind, url, onClose }: {
  kind: 'invitation' | 'reset'
  url: string | null
  onClose: () => void
}) {
  const { t } = useTranslation()
  return (
    <Dialog open={url !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      {url && (
        <DialogContent padded={false}>
          <DialogHeader className="px-6 py-4">
            <DialogTitle>
              {t(kind === 'invitation' ? 'invitation.linkTitle' : 'members.resetPassword')}
            </DialogTitle>
            <DialogDescription>
              {t(kind === 'invitation' ? 'invitation.linkBody' : 'members.resetPasswordBody')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-wrap gap-2 space-y-0 pt-0">
            <Input className="flex-1 min-w-40" value={url} readOnly
              aria-label={t(kind === 'invitation' ? 'invitation.linkTitle' : 'members.resetPassword')}
              onFocus={(event) => event.currentTarget.select()} />
            <CopyButton value={url} label={t('invitation.copyLink')} />
          </DialogBody>
        </DialogContent>
      )}
    </Dialog>
  )
}
