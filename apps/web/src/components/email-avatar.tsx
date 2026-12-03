import { useQuery } from '@tanstack/react-query'
import { loadAvatar } from '@/lib/avatar-cache'
import { useWorkspace } from '@/lib/workspace'
import { LetterAvatar } from './brand-icons'

export function EmailAvatar({ email, text, size }: {
  email: string | null | undefined
  text: string
  size?: 'xs' | 'sm' | 'md'
}) {
  const { enhancedAvatar, user } = useWorkspace()
  const address = email?.trim().toLowerCase() ?? ''
  const { data } = useQuery({
    queryKey: ['avatar', user.id, address],
    enabled: enhancedAvatar && address.includes('@'),
    queryFn: () => loadAvatar(user.id, address),
    staleTime: (query) => Math.max(0, (query.state.data?.expiresAt ?? 0) - query.state.dataUpdatedAt),
    retry: false,
  })
  return <LetterAvatar text={text} size={size} imageSrc={enhancedAvatar ? data?.src : null} />
}
