import { shared } from './runtime.js'
import { createInteractionStateHub, interactionStateDomain } from './interaction-state.js'
import { SERVICE_TIERS } from './service-level.js'
import { createResponseHub, responseDomain } from './response-store.js'
import { inspectorInvocations } from './inspector-service.js'
import { createInspectorTool } from './inspector-tool.js'
import { createRequestAssociationHub } from './request-association.js'
import { createFileSliceHub } from './file-slicing.js'
import { createFileSlicingTool } from './file-slicing-tool.js'
const { default: z } = await shared('@deepseek-ai/schemastery')
const { GoogleGenAI } = await shared('@google/genai')
const { launchEnvironmentOf } = await shared('@deepseek-ai/dsh-launch-environment')
import {
  createArgonAdapter,
  createConfiguredInteractionQuery,
  installGemini4PiAiPatch,
  resolveConfigValues,
  detectPiAiArgonRoutes,
  reconcileGemini4ReasoningSelection,
  PROVIDER,
  NATIVE_PROVIDER,
  LEVELS,
  MAX_SINGLE_CALL_TOKENS,
  MAX_LONG_DECODE_TOKENS,
} from './adapter.js'
import {
  diagnosticDomain,
  diagnosticWriter,
  createDiagnosticHub,
  diagnosticsInvocation,
  recoveryInvocations,
  ArgonDiagnosticsService,
} from './diagnostic-store.js'

export const name = 'local-vertex-argon'
export const inject = ['llm']
export const Config = z.object({
  showInModelPicker: z.boolean().default(true).volatile(),
  reasoning: z.union(LEVELS).default('medium').volatile(),
  longDecode: z.boolean().default(true).volatile(),
  googleProtocol: z.union(['generate-content', 'interactions']).default('generate-content').volatile(),
  vertexProtocol: z.union(['generate-content', 'interactions']).default('generate-content').volatile(),
  googleServiceTier: z.union(SERVICE_TIERS).default('standard').volatile(),
  vertexServiceTier: z.union(SERVICE_TIERS).default('standard').volatile(),
  vertexPaygoOnly: z.boolean().default(false).volatile(),
  retainRawResponses: z.boolean().default(false).volatile(),
  allowGeminiFilesApi: z.boolean().default(false).volatile(),
  interactionsBackground: z.boolean().default(false).volatile(),
  allowInteractionStorage: z.boolean().default(false).volatile(),
  interactionsToolRetrieval: z.union(['off', 'explicit', 'auto']).default('explicit').volatile(),
  contextWindow: z.number().step(1).min(1).max(1048576).default(1048576).volatile(),
  maxTokens: z.number().step(1).min(1).max(MAX_LONG_DECODE_TOKENS).default(MAX_SINGLE_CALL_TOKENS).volatile(),
})

export function apply(ctx, config) {
  const hub = createDiagnosticHub()
  const associations = createRequestAssociationHub((id, locator) => hub.link(id, locator))
  ctx.effect(() => () => associations.close(), 'vertex-argon: request association lifetime')
  const taskHub = createInteractionStateHub()
  const responseHub = createResponseHub()
  const fileSliceHub = createFileSliceHub()
  const query = createConfiguredInteractionQuery(ctx, () => config)
  ctx.effect(() => () => query.close(), 'vertex-argon: read-only query lifetime')
  ctx.effect(() => () => responseHub.close(), 'vertex-argon: raw response memory lifetime')
  ctx.effect(() => () => taskHub.close(), 'vertex-argon: background interaction recovery lifetime')
  ctx.effect(() => () => fileSliceHub.close(), 'vertex-argon: file slicing lifetime')
  ctx.inject?.(['storageDomain'], async storageCtx => {
    let disposed = false, domain
    storageCtx.effect(() => async () => { disposed = true; await responseHub.detach(domain) }, 'vertex-argon: opt-in raw response retention')
    try {
      domain = await storageCtx.storageDomain.open(responseDomain)
      if (disposed) { await domain.close(); return }
      responseHub.attach(domain)
    } catch {
      try { await domain?.close() } catch {}
      storageCtx.logger?.warn?.('Gemini 4 Adapter raw response storage unavailable; enabled captures are memory-only.')
    }
  })
  ctx.inject?.(['storageDomain'], async storageCtx => {
    let disposed = false, domain
    storageCtx.effect(() => async () => { disposed = true; await taskHub.detach(domain) }, 'vertex-argon: background interaction recovery')
    try {
      domain = await storageCtx.storageDomain.open(interactionStateDomain)
      if (disposed) { await domain.close(); return }
      taskHub.attach(domain)
    } catch {
      try { await domain?.close() } catch {}
      taskHub.fail()
      storageCtx.logger?.warn?.('Gemini 4 Adapter background recovery storage unavailable; background creation is disabled.')
    }
  })
  ctx.inject?.(['storageDomain'], async storageCtx => {
    let disposed = false
    let writer
    storageCtx.effect(() => async () => {
      disposed = true
      if (writer) hub.detachWriter(writer)
      await writer?.close()
    }, 'vertex-argon: bounded diagnostics')
    let domain
    try {
      domain = await storageCtx.storageDomain.open(diagnosticDomain)
      if (disposed) {
        await domain.close()
        return
      }
      writer = diagnosticWriter(domain, message => storageCtx.logger?.warn?.(message))
      hub.attachWriter(writer)
    } catch {
      try { await domain?.close() } catch {}
      storageCtx.logger?.warn?.('Gemini 4 Adapter diagnostic storage could not open; model requests remain available.')
    }
  })
  ctx.inject?.(['typert'], tctx => {
    tctx.effect(() => tctx.typert.register({
      package: 'dsh-vertex-argon',
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: [diagnosticsInvocation(), ...recoveryInvocations(), ...inspectorInvocations()],
    }), 'vertex-argon: diagnostics remote descriptor')
  })
  try {
    if (ctx.root && ctx.events) new ArgonDiagnosticsService(ctx, hub, taskHub, {responseHub, query, readEvent: request => ctx.get?.('sessionQuery')?.readEvent(request)})
  } catch {}
  ctx.inject?.(['tools', 'vertexArgonDiagnostics'], toolCtx => {
    toolCtx.effect(() => toolCtx.tools.register(createInspectorTool(toolCtx.vertexArgonDiagnostics)), 'vertex-argon: read-only inspection tool')
  })
  const environment = launchEnvironmentOf(ctx)
  const resolveSecret = async secretName => {
    const cred = await ctx?.get?.('credentials')?.resolve?.(secretName)
    if (cred?.value) return cred.value
    return environment.get(secretName)?.value
  }
  const readRawAllowFilesApi = raw => {
    const source = typeof raw === 'function' ? raw() : raw
    const field = source?.allowGeminiFilesApi
    return (field && typeof field === 'object' && typeof field.get === 'function') ? field.get() : field
  }
  const sliceToolSyncers = new Set()
  let sliceToolSyncFailed = false
  const syncSliceTools = () => {
    let allSucceeded = true
    for (const sync of [...sliceToolSyncers]) {
      try {
        sync()
      } catch {
        allSucceeded = false
      }
    }
    sliceToolSyncFailed = !allSucceeded
    return allSucceeded
  }
  ctx.inject?.(['tools'], toolCtx => {
    let disposeTool = null
    let disposed = false
    const sync = () => {
      if (disposed) return
      let enabled = false
      try { enabled = resolveConfigValues(config).allowGeminiFilesApi === true } catch { enabled = false }
      if (enabled && !disposeTool) {
        disposeTool = toolCtx.tools.register(createFileSlicingTool({
          ctx,
          getConfig: () => resolveConfigValues(config),
          getRoutes: () => {
            const cfg = resolveConfigValues(config)
            return detectPiAiArgonRoutes(ctx, cfg.routes)
          },
          resolveSecret,
          GoogleGenAI,
          fileSliceHub,
        }))
      } else if (!enabled && disposeTool) {
        const release = disposeTool
        disposeTool = null
        release?.()
      }
    }
    toolCtx.effect(() => {
      sliceToolSyncers.add(sync)
      return () => {
        disposed = true
        sliceToolSyncers.delete(sync)
        const release = disposeTool
        disposeTool = null
        release?.()
      }
    }, 'vertex-argon: opt-in file slicing tool')
    try {
      sync()
    } catch {
      sliceToolSyncFailed = true
      toolCtx.logger?.warn?.('Gemini 4 Adapter file slicing tool registration failed; will retry on configuration update.')
    }
  })
  const recordDiagnostic = record => hub.record(record)
  const adapter = createArgonAdapter(ctx, () => config, undefined, undefined, recordDiagnostic, taskHub, responseHub, undefined, fileSliceHub)
  const unpatchPiAi = installGemini4PiAiPatch(recordDiagnostic, () => config, responseHub)
  let registration
  try {
    registration = ctx.llm.registerAdapter([PROVIDER], adapter)
    ctx.effect(() => () => {
      try {
        registration?.()
      } finally {
        unpatchPiAi()
      }
    })
  } catch (error) {
    try {
      registration?.()
    } finally {
      unpatchPiAi()
    }
    throw error
  }
  if (typeof ctx.on === 'function') {
    ctx.on('llm/stream', (options, next) => {
      if (options?.sessionId && options?.provider && options?.model) {
        fileSliceHub.observeSessionRoute(options.sessionId, { provider: options.provider, model: options.model })
      }
      return associations.stream(options, next)
    })
    ctx.on('agent/assistant-stream', payload => associations.frame(payload))
    ctx.on('session/event', (session, event) => associations.event(session, event))
    ctx.on('agent/disposed', ({agent}) => {
      if (agent?.id) fileSliceHub.clearSession(agent.id)
      associations.dispose(agent)
    })
    ctx.on('agent/request', async (_payload, next) => {
      const proposed = await next()
      if (
        proposed?.provider === PROVIDER ||
        ((proposed?.provider === 'google' || proposed?.provider === NATIVE_PROVIDER) &&
          /^(?:models\/)?gemini-4\b/i.test(proposed?.model ?? ''))
      ) {
        return reconcileGemini4ReasoningSelection(proposed, proposed?.model)
      }
      return proposed
    })
    let moving = false
    let lastRoutesSnap = JSON.stringify(detectPiAiArgonRoutes(ctx))
    const followNativeAndSync = () => {
      if (moving || typeof ctx.llm.listProviders !== 'function') return
      const nextRoutesSnap = JSON.stringify(detectPiAiArgonRoutes(ctx))
      const routesChanged = nextRoutesSnap !== lastRoutesSnap
      lastRoutesSnap = nextRoutesSnap
      const ids = ctx.llm.listProviders().map(p => p.id)
      const nativeIdx = ids.indexOf(NATIVE_PROVIDER)
      const argonIdx = ids.indexOf(PROVIDER)
      const needsMove = nativeIdx >= 0 && argonIdx >= 0 && argonIdx < nativeIdx
      if (!needsMove && !routesChanged) return
      moving = true
      try {
        registration?.replace?.([PROVIDER])
      } finally {
        moving = false
      }
    }
    ctx.on('llm/adapters-updated', followNativeAndSync)
    ctx.on('settings/document-updated', followNativeAndSync)
    followNativeAndSync()
    let lastSnap = JSON.stringify(resolveConfigValues(config))
    ctx.on('loader/volatile-update', () => {
      let rawAllowFiles = false
      try {
        rawAllowFiles = readRawAllowFilesApi(config) === true
      } catch {
        rawAllowFiles = false
      }
      if (!rawAllowFiles) {
        fileSliceHub.revokeConsent()
      }
      const resolved = resolveConfigValues(config)
      const nextSnap = JSON.stringify(resolved)
      if (resolved.allowGeminiFilesApi !== true) {
        fileSliceHub.revokeConsent()
      }
      if (nextSnap === lastSnap && !sliceToolSyncFailed) return
      const synced = syncSliceTools()
      if (synced) lastSnap = nextSnap
      if (typeof registration?.replace === 'function') registration.replace([PROVIDER])
      else ctx.emit?.('llm/adapters-updated')
    })
  }
  ctx.inject?.(['settings'], settingsCtx => {
    settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber), 'vertex-argon: dedicated settings page')
  })
}
