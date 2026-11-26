import { createError, type H3Event } from 'h3'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { NitroApp } from 'nitropack/types'
import type { MailHostPorts, MailStore } from '../../lib/ports'
import { createMailStack, type MailStack } from '../../lib/stack'
import { startMailBackground } from '../../lib/background'
import { createLogTransport, createSmtpTransport } from '../../lib/services/transports'
import { createImapPoller } from '../../lib/services/imap'
import { createOpenMailClient, type OpenMailClient } from '../../lib/services/openmail'
import { createMailOwnerScope, MailOwnerScopeError } from '../../lib/owner-scope'
import { createClaudeRunner, createMailReader, type RunModel } from '../../lib/services/reader'
import type { MailService } from '../../lib/services/mail'
import type { InboundService } from '../../lib/services/inbound'
import type { MailTransport } from '../../shared/types'

// Everything the host app gives agent mail on the server. Call defineMailHost once, from a Nitro
// plugin in the host:
//
//   export default defineNitroPlugin(nitroApp => defineMailHost(nitroApp, { ... }))
export interface MailServerHost extends MailHostPorts {
  // Opened on first use, so a broken mail store never takes the host down at boot.
  store: () => MailStore
  // Owner routes (/api/mail/*): throw (401/403) unless the owner's session is on the request.
  requireOwner: (event: H3Event) => Promise<void>
  // Agent routes (/api/internal/mail/*): throw unless the request carries the internal token.
  requireAgent: (event: H3Event) => Promise<void>
  // Replaces the configured transport (log or SMTP). With OpenMail configured, drafts from an
  // OpenMail address still go through OpenMail; every other sender goes through this one.
  transport?: MailTransport
  // The model the inbound reader runs. Default: the Claude Code CLI, tool-less (createClaudeRunner).
  runModel?: RunModel
  // A host can restrict the provider client to the owner’s inbox or use its own policy broker.
  openmailClient?: OpenMailClient
}

export interface MailRuntimeConfig {
  smtpUrl: string
  imapUrl: string
  sendDelaySeconds: number
  claudeBin: string
  openmail: {
    apiKey: string
    baseUrl: string
    wsUrl: string
    podId: string
    ownerAddress: string
    model: string
    digestHour: number
  }
}

export interface MailOwnerHost {
  host: MailServerHost
  // Required in multi-owner mode. Credentials never inherit from a different owner's config.
  config: MailRuntimeConfig
}

export interface MailOwnersDefinition {
  owners: Record<string, MailOwnerHost>
  // Resolve from an authenticated server-side identity. A route parameter or browser-selected
  // owner is insufficient. The selected host's requireOwner/requireAgent still checks the request.
  resolveOwner: (event: H3Event, caller: 'owner' | 'agent') => string | Promise<string>
}

type OwnerRuntime = MailOwnerHost & {
  stack?: MailStack
  imapPoll?: () => Promise<void>
}

let singleOwner: OwnerRuntime | undefined
let ownerScope: ReturnType<typeof createMailOwnerScope<OwnerRuntime>> | undefined
let resolveOwner: MailOwnersDefinition['resolveOwner'] | undefined

const assertUnconfigured = () => {
  if (singleOwner || ownerScope) throw new Error('[mail] Mail host is already configured')
}

const startOwnerBackground = (nitroApp: NitroApp, runtime: OwnerRuntime): void => {
  const config = runtime.config
  const background = startMailBackground({
    stack: () => stackFor(runtime),
    pollImap: () => runtime.imapPoll?.() ?? Promise.resolve(),
    openmail: config.openmail.apiKey ? { wsUrl: config.openmail.wsUrl, apiKey: config.openmail.apiKey } : undefined,
  })
  nitroApp.hooks.hook('close', () => background.stop())
}

export const defineMailHost = (nitroApp: NitroApp, definition: MailServerHost): void => {
  assertUnconfigured()
  singleOwner = { host: definition, config: useRuntimeConfig().mail }
  startOwnerBackground(nitroApp, singleOwner)
}

export const defineMailOwners = (nitroApp: NitroApp, definition: MailOwnersDefinition): void => {
  assertUnconfigured()
  const owners = new Map<string, OwnerRuntime>(Object.entries(definition.owners).map(([id, owner]) => [id, { ...owner }]))
  if (!owners.size || owners.has('')) throw new Error('[mail] At least one named mail owner is required')
  ownerScope = createMailOwnerScope(owners)
  resolveOwner = definition.resolveOwner
  for (const runtime of owners.values()) startOwnerBackground(nitroApp, runtime)
}

const currentOwner = (): OwnerRuntime => {
  if (ownerScope) {
    try { return ownerScope.current() }
    catch (error) {
      if (error instanceof MailOwnerScopeError) throw createError({ statusCode: 403, statusMessage: error.message })
      throw error
    }
  }
  if (!singleOwner) throw createError({ statusCode: 503, statusMessage: 'Mail is not set up in this app (defineMailHost)' })
  return singleOwner
}

// Enter the selected owner's context before route auth and service access. Every mail route uses
// this boundary, including agents and direct resource URLs.
export const runMailRequest = async <T>(event: H3Event, caller: 'owner' | 'agent', work: () => T | Promise<T>): Promise<T> => {
  const authorized = async (): Promise<T> => {
    const host = currentOwner().host
    await (caller === 'owner' ? host.requireOwner(event) : host.requireAgent(event))
    return work()
  }
  if (!ownerScope || !resolveOwner) return authorized()
  const owner = await resolveOwner(event, caller)
  try { return await ownerScope.run(owner, authorized) }
  catch (error) {
    if (error instanceof MailOwnerScopeError) throw createError({ statusCode: 403, statusMessage: error.message })
    throw error
  }
}

export const useMailHost = (): MailServerHost => currentOwner().host

const stackFor = (runtime: OwnerRuntime): MailStack => {
  if (runtime.stack) return runtime.stack
  const h = runtime.host
  const config = runtime.config
  const owner = config.openmail.ownerAddress
  const openmail = config.openmail.apiKey
    ? {
        client: h.openmailClient ?? createOpenMailClient({ apiKey: config.openmail.apiKey, baseUrl: config.openmail.baseUrl, podId: config.openmail.podId }),
        reader: createMailReader(h.runModel ?? createClaudeRunner({ claudeBin: config.claudeBin || 'claude', model: config.openmail.model }), h.owner),
        ownerAddress: owner,
        digestHour: Number(config.openmail.digestHour),
      }
    : undefined
  if (openmail && !owner) throw new Error('[mail] NUXT_MAIL_OPENMAIL_OWNER_ADDRESS is required with OpenMail')
  const created = createMailStack({
    host: h, store: h.store(), now: () => new Date(), sendDelaySeconds: Number(config.sendDelaySeconds),
    transport: h.transport ?? (config.smtpUrl ? createSmtpTransport(config.smtpUrl) : createLogTransport()),
    hostTransport: h.transport,
    openmail,
  })
  if (config.imapUrl) runtime.imapPoll = createImapPoller(config.imapUrl, created.repo, created.mail, () => new Date())
  runtime.stack = created
  return created
}

const useMailStack = (): MailStack => stackFor(currentOwner())

// The migrations folder at runtime. The server bundle has no files next to it, so look for the
// installed package from the working directory up (workspaces hoist node_modules), then in this
// repo (developing the package).
export const mailMigrationsDir = (dialect: 'sqlite' | 'pg'): string => {
  const inPackage = join('lib', 'storage', dialect, 'migrations')
  const candidates: string[] = []
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    candidates.push(join(dir, 'node_modules', '@icety', 'agent-mail', inPackage))
    if (dirname(dir) === dir) break
  }
  candidates.push(join(process.cwd(), inPackage))
  const found = candidates.find(dir => existsSync(join(dir, 'meta', '_journal.json')))
  if (!found) throw new Error(`[mail] ${dialect} migrations not found from ${process.cwd()}`)
  return found
}

export const useMailService = (): MailService => useMailStack().mail
// Undefined when OpenMail is not configured (NUXT_MAIL_OPENMAIL_API_KEY).
export const useMailInbound = (): InboundService | undefined => useMailStack().inbound
export const requireMailInbound = (): InboundService => {
  const inbound = useMailInbound()
  if (!inbound) throw createError({ statusCode: 404, statusMessage: 'Agent mail is not configured' })
  return inbound
}
