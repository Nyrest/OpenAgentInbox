/**
 * Single mapping from message lifecycle states to semantic badge variants so every view
 * colors the same state the same way.
 *
 * Provider acceptance ("accepted" / "sent") is intentionally not green: only a confirmed
 * delivery is a success. Pending work is informational, deferrals need attention, and
 * terminal failures are destructive.
 */
export type StatusVariant = 'success' | 'warning' | 'info' | 'destructive' | 'secondary' | 'outline'

export function messageStatusVariant(status: string | null | undefined): StatusVariant {
  switch (status) {
    case 'delivered':
      return 'success'
    case 'bounced':
    case 'failed':
    case 'complained':
      return 'destructive'
    case 'deferred':
      return 'warning'
    case 'queued':
    case 'sending':
    case 'scheduled':
      return 'info'
    case 'accepted':
    case 'sent':
      return 'secondary'
    default:
      // received, cancelled, unknown and anything new stay quiet.
      return 'outline'
  }
}
