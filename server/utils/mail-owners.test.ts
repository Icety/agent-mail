import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { createError, createEvent } from 'h3'
import type { NitroApp } from 'nitropack/types'
import { createFakeHost } from '../../lib/test-support'
import { createSqliteMailStore } from '../../lib/storage/sqlite/store'
import { defineMailOwners, useMailHost, useMailService, type MailRuntimeConfig } from './mail-host'
import { mailHandler } from './mail-handler'

// Route auth and asynchronous service selection must remain bound to the authenticated owner;
// a service-only test cannot detect a route that forgot the request scope.
test('concurrent owner and agent routes isolate mail stores and reject unrecognized or unauthorized owners', async () => {
  const stopped: (() => void)[] = []
  const databases: Database[] = []
  const config: MailRuntimeConfig = {
    smtpUrl: '', imapUrl: '', sendDelaySeconds: 10, claudeBin: '',
    openmail: { apiKey: '', baseUrl: 'https://api.openmail.sh', wsUrl: '', podId: '', ownerAddress: '', model: 'haiku', digestHour: 8 },
  }
  const owners = Object.fromEntries(['Thomas', 'Sanne'].map(name => {
    const db = new Database(':memory:')
    databases.push(db)
    const store = createSqliteMailStore(db)
    const fake = createFakeHost([{ id: 'project', name: 'Leo Speak' }], { conversation: 'project' })
    return [name, {
      config,
      host: {
        ...fake.host, owner: { name, fullName: name }, store: () => store,
        requireOwner: async (event: ReturnType<typeof createEvent>) => {
          if (!event.context.authorized) throw createError({ statusCode: 401 })
        },
        requireAgent: async (event: ReturnType<typeof createEvent>) => {
          if (!event.context.agentAuthorized) throw createError({ statusCode: 401 })
        },
      },
    }]
  }))
  const nitro = { hooks: { hook: (_: string, stop: () => void) => { stopped.push(stop) } } } as unknown as NitroApp
  const event = (owner: string, authorized = true, agentAuthorized = false) => {
    const request = new IncomingMessage(new Socket())
    const result = createEvent(request, new ServerResponse(request))
    Object.assign(result.context, { owner, authorized, agentAuthorized })
    return result
  }
  defineMailOwners(nitro, { owners, resolveOwner: event => event.context.owner })
  const create = mailHandler('owner', async () => {
    const service = useMailService()
    const name = useMailHost().owner.name
    await service.saveSender({ agentId: 'project', address: `${name.toLowerCase()}@example.test`, name, isDefault: true })
    // Both handlers suspend after selecting their service, then use the no-argument accessor again.
    await new Promise(resolve => setTimeout(resolve, name === 'Thomas' ? 10 : 1))
    return useMailService().createDraft({ conversationId: 'conversation', to: ['recipient@example.test'], cc: [], subject: name, body: name })
  })
  const list = mailHandler('owner', () => useMailService().listDrafts({}))
  const thread = mailHandler('owner', event => useMailService().thread(event.context.draftId))
  const agentList = mailHandler('agent', () => useMailService().listDrafts({}))
  try {
    const [thomas, sanne] = await Promise.all([create(event('Thomas')), create(event('Sanne'))])
    expect((await list(event('Thomas'))).map(row => row.subject)).toEqual(['Thomas'])
    expect((await list(event('Sanne'))).map(row => row.subject)).toEqual(['Sanne'])
    expect(thomas.from).toBe('thomas@example.test')
    expect(sanne.from).toBe('sanne@example.test')
    for (const name of ['Thomas', 'Sanne']) {
      const foreign = event(name)
      foreign.context.draftId = name === 'Thomas' ? sanne.id : thomas.id
      await expect(thread(foreign)).rejects.toMatchObject({ statusCode: 404 })
      await expect(list(event(name, false))).rejects.toMatchObject({ statusCode: 401 })
      await expect(agentList(event(name))).rejects.toMatchObject({ statusCode: 401 })
      expect((await agentList(event(name, false, true))).map(row => row.subject)).toEqual([name])
    }
    const sharedId = crypto.randomUUID()
    databases[0]!.query('UPDATE mail_drafts SET id = ? WHERE id = ?').run(sharedId, thomas.id)
    databases[1]!.query('UPDATE mail_drafts SET id = ? WHERE id = ?').run(sharedId, sanne.id)
    for (const name of ['Thomas', 'Sanne']) {
      const own = event(name)
      own.context.draftId = sharedId
      expect((await thread(own)).draft.body).toBe(name)
    }
    for (const unknown of ['', 'Other', '__proto__']) {
      await expect(list(event(unknown))).rejects.toMatchObject({ statusCode: 403 })
    }
    expect(() => useMailHost()).toThrow('Mail owner is not available')
  } finally {
    for (const stop of stopped) stop()
    for (const db of databases) db.close()
  }
})
