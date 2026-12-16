import { useTranslation } from 'react-i18next'

export function TechnicalDetails({ codes }: { codes: string[] }) {
  const { t } = useTranslation()
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer font-medium">{t('common.technicalDetails')}</summary>
      <ul className="mt-1 space-y-1">
        {codes.map((code, i) => <li key={i}><code className="break-all">{code}</code></li>)}
      </ul>
    </details>
  )
}
