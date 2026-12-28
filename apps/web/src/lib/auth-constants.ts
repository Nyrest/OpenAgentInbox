/** Standard OAuth scopes about the signed-in account; they grant no mail or API permission. */
export const ACCOUNT_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const
export const API_KEY_CONFIG_ID = 'organization'
export const API_KEY_PERMISSIONS_NAMESPACE = 'openagentinbox'
export const CLIENT_IP_HEADER = 'x-openagentinbox-client-ip'
export const PASSWORD_LIMITS = { minPasswordLength: 12, maxPasswordLength: 128 } as const
