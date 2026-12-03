import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

export const Route = createFileRoute('/')({ component: Home })

function Home() {
  const { t } = useTranslation()
  return <main data-route="index"><h1>{t('app.name')}</h1></main>
}
