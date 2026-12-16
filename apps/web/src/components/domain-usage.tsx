import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import type { listProviderConnections } from '@/server/providers.functions'

type Domains = Awaited<ReturnType<typeof listProviderConnections>>[number]['domains']

export function DomainUsage({ domains }: { domains: Domains }) {
  const { t } = useTranslation()
  if (!domains.length) return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <p className="text-muted-foreground">{t('providers.unused')}</p>
      <Link to="/domains" search={{ add: true }} onClick={event => event.stopPropagation()}
        className="font-medium text-primary underline-offset-4 hover:underline">
        {t('providers.addDomain')}
      </Link>
    </div>
  )
  const groups = new Map<string, Domains>()
  for (const domain of domains) groups.set(domain.id, [...groups.get(domain.id) ?? [], domain])
  return (
    <div className="space-y-1.5 text-xs">
      <p className="text-muted-foreground">{t('providers.usedBy', { count: groups.size })}</p>
      <ul className="divide-y divide-border/60">
        {Array.from(groups, ([id, links]) => (
          <li key={id} className="flex flex-wrap items-center justify-between gap-1.5 py-1.5">
            <span className="break-all font-mono">{links[0]!.name}</span>
            <span className="flex flex-wrap gap-1">
              {links.map(({ role }) => (
                <Badge key={role} variant="outline" className="px-2">
                  {t(role === 'receive' ? 'domains.service.receiving' : 'domains.service.sending')}
                </Badge>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
