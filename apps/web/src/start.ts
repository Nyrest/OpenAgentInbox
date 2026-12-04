import { AppError, errorCodeSchema, ValidationError } from '@openagentinbox/shared'
import { createCsrfMiddleware, createMiddleware, createStart } from '@tanstack/react-start'
import { setResponseStatus } from '@tanstack/react-start/server'
import { ZodError } from 'zod'

const csrf = createCsrfMiddleware({ filter: (context) => context.handlerType === 'serverFn' })

/**
 * Recognises application errors structurally as well as by class. During development, hot reloads can load
 * a second copy of the shared package, so `instanceof` alone would hide a helpful message behind "Request failed".
 */
export function asAppError(error: unknown): AppError | null {
  if (error instanceof AppError) return error
  if (typeof error !== 'object' || error === null || !(error instanceof Error)) return null
  const candidate = error as Error & { code?: unknown; status?: unknown; details?: unknown }
  const code = errorCodeSchema.safeParse(candidate.code)
  if (!code.success || typeof candidate.status !== 'number' || candidate.status < 400 || candidate.status > 599) return null
  const details = typeof candidate.details === 'object' && candidate.details !== null
    ? candidate.details as Record<string, unknown> : undefined
  return new AppError(code.data, candidate.message, candidate.status, details)
}

const sanitizeErrors = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  try {
    return await next()
  } catch (error) {
    const appError = asAppError(error)
    if (appError) {
      setResponseStatus(appError.status)
      throw appError
    }
    if (error instanceof ZodError) {
      setResponseStatus(400)
      throw new ValidationError()
    }
    setResponseStatus(500)
    console.error(JSON.stringify({ event: 'server_function_failed', error: error instanceof Error ? error.name : typeof error }))
    throw new AppError('internal_error', 'Request failed', 500)
  }
})

export const startInstance = createStart(() => ({
  requestMiddleware: [csrf],
  functionMiddleware: [sanitizeErrors],
}))
