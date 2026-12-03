import { AppError, ValidationError } from '@openagentinbox/shared'
import { createCsrfMiddleware, createMiddleware, createStart } from '@tanstack/react-start'
import { setResponseStatus } from '@tanstack/react-start/server'
import { ZodError } from 'zod'

const csrf = createCsrfMiddleware({ filter: (context) => context.handlerType === 'serverFn' })

const sanitizeErrors = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  try {
    return await next()
  } catch (error) {
    if (error instanceof AppError) {
      setResponseStatus(error.status)
      throw error
    }
    if (error instanceof ZodError) {
      setResponseStatus(400)
      throw new ValidationError()
    }
    setResponseStatus(500)
    console.error(JSON.stringify({ event: 'server_function_failed' }))
    throw new AppError('internal_error', 'Request failed', 500)
  }
})

export const startInstance = createStart(() => ({
  requestMiddleware: [csrf],
  functionMiddleware: [sanitizeErrors],
}))
