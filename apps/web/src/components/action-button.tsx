import { useMutation } from '@tanstack/react-query'
import type { ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'

// Row actions can run independently, including on different rows of the same table.
export function ActionButton({ onClick, ...props }: Omit<ComponentProps<typeof Button>, 'onClick' | 'loading'> & {
  onClick: () => Promise<void>
}) {
  const { t } = useTranslation()
  const { notify } = useToast()
  const action = useMutation({
    mutationFn: onClick,
    onError: () => notify(t('common.unexpectedError'), 'error'),
  })
  return <Button {...props} loading={action.isPending} onClick={() => action.mutate()} />
}
