import { createFileRoute } from '@tanstack/react-router'
import { Automations } from '@/components/automations/list'
import { PagePending } from '@/components/page-pending'
import { currentWorkspace } from '@/lib/queries/session'
import { automationOptions } from '@/lib/queries/automations'

export const Route = createFileRoute('/_app/automations/')({
  loader: async ({ context: { queryClient } }) => {
    const org = await currentWorkspace(queryClient)
    if (org) await queryClient.ensureQueryData(automationOptions(org.id))
  },
  pendingComponent: PagePending,
  component: Automations,
})
