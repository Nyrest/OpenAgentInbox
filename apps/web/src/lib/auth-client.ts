import { passkeyClient } from '@better-auth/passkey/client'
import { lastLoginMethodClient, twoFactorClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'

export const authClient = createAuthClient({
  basePath: '/api/auth',
  plugins: [lastLoginMethodClient(), twoFactorClient(), passkeyClient()],
})
