import { AsyncLocalStorage } from 'node:async_hooks'
import type { Db } from '@openagentinbox/db'
import { sql } from 'drizzle-orm'

const transactionContext = new AsyncLocalStorage<{ db: Db; tx: Db }>()

export function useOAuthGrantTransaction(db: Db): Db {
  return new Proxy(db, {
    get(target, property) {
      const context = transactionContext.getStore()
      const source = context?.db === target ? context.tx : target
      const value = Reflect.get(source, property, source)
      return typeof value === 'function' ? value.bind(source) : value
    },
  })
}

export async function withOAuthGrantLock<T>(db: Db, action: (tx: Db) => Promise<T>): Promise<T> {
  const context = transactionContext.getStore()
  if (context?.db === db) return action(context.tx)
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(481283506, 4)`)
    return transactionContext.run({ db, tx }, () => action(tx))
  })
}
