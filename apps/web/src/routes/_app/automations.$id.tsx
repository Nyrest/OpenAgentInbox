import { createFileRoute } from '@tanstack/react-router'
import { AutomationEditor } from '@/components/automations/editor'

export const Route = createFileRoute('/_app/automations/$id')({ component: EditAutomation })

function EditAutomation() {
  return <AutomationEditor id={Route.useParams().id} />
}
