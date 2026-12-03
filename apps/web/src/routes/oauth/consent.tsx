import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/oauth/consent')({
  component: () => <main data-route="oauth-consent" />,
})
