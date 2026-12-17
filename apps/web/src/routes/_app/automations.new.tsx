import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { AutomationEditor } from '@/components/automations/editor'
import { templates } from '@/components/automations/model'

export const Route = createFileRoute('/_app/automations/new')({
  validateSearch: z.object({ inboxId: z.string().optional(), template: z.enum(templates).optional(), duplicate: z.string().optional() }),
  component: NewAutomation,
})

function NewAutomation() {
  return <AutomationEditor {...Route.useSearch()} />
}
