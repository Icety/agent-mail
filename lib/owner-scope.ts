import { AsyncLocalStorage } from 'node:async_hooks'

export class MailOwnerScopeError extends Error {
  constructor() { super('Mail owner is not available') }
}

// Each owner supplies an isolated store, credentials and service cache. Request context follows
// asynchronous work, so concurrent requests cannot swap the services selected by another owner.
export function createMailOwnerScope<T>(owners: ReadonlyMap<string, T>) {
  const context = new AsyncLocalStorage<T>()
  return {
    run: <R>(owner: string, work: () => R): R => {
      const value = owners.get(owner)
      if (value === undefined) throw new MailOwnerScopeError()
      return context.run(value, work)
    },
    current: (): T => {
      const value = context.getStore()
      if (value === undefined) throw new MailOwnerScopeError()
      return value
    },
  }
}
