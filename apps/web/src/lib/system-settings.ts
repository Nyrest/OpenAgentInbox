import { queryOptions } from '@tanstack/react-query'
import { getSystemSettings } from '@/server/system-settings.functions'

export const systemSettingsQuery = queryOptions({
  queryKey: ['system-settings'],
  queryFn: () => getSystemSettings(),
  staleTime: 300_000,
})
