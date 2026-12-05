import { createGoogleConnection } from './google-connection.js'
import { interactionImageRequestTarget } from './interaction-image.js'
import { durableInteractionTransport } from './interaction-state.js'
import { createArgonDiagnosticTracker } from './diagnostics.js'
import { interactionExitReason } from './interaction-lifecycle.js'
import { resolveServicePolicy } from './service-level.js'
import {
  resolveGemini4ReasoningLevel,
  defaultReasoningForModel,
  isGoogleApiModel,
  officialUpstreamModel,
} from './interactions-input.js'
import { filesBaseEndpoint } from './files-transport.js'

const terminalStates = new Set(['completed', 'requires_action', 'incomplete', 'failed', 'cancelled', 'budget_exceeded'])
export function assertInteractionOptions(options, cfg, route) {
  const requestedMax = options.maxTokens === undefined ? cfg.maxTokens : options.maxTokens
  const maxCeiling = cfg.explicitMaxTokensCap ?? cfg.maxTokens
  if (!Number.isSafeInteger(requestedMax) || requestedMax <= 0 || requestedMax > maxCeiling) throw new Error('Interactions output budget must be a positive integer within the configured effective cap.')
  const max = cfg.longDecode === false ? Math.min(requestedMax, 65536) : requestedMax
  const defaultReasoning = cfg?.hasExplicitReasoning === false ? defaultReasoningForModel(options.model) : cfg.reasoning
  const resolvedReasoning = resolveGemini4ReasoningLevel(options, options.model, defaultReasoning)
  if (!resolvedReasoning.ok) {
    if (resolvedReasoning.errorType === 'conflict') {
      throw new Error('Conflicting reasoning and reasoningEffort options in Interactions request.')
    }
    throw new Error(resolvedReasoning.supportsXhigh ? 'Gemini 4 (Hydrogen / Neon) requires low, medium, high, or xhigh thinking.' : 'Gemini 4 Carbon requires low, medium, or high thinking.')
  }
  const level = resolvedReasoning.level
  if (cfg.interactionsBackground && !cfg.allowInteractionStorage) throw new Error('Background Interactions requires explicit cloud-storage consent in Gemini 4 Adapter settings.')
  if (max > 65536 && !cfg.interactionsBackground) throw new Error('Interactions above 65,536 tokens requires background execution; no request was sent.')
  if (route === 'google-vertex' && max > 65536) throw new Error('Vertex Interactions long decode is not verified; choose GenerateContent or explicitly lower the budget to 65,536.')
  return { maxTokens: max, reasoning: level }
}

export function createInteractionsHandler({ ctx, GoogleGenAI, resolveSecret, getRoutes, taskHub, recordDiagnostic, responseHub, structuredOutput, fileSliceHub, getLiveConfig }) {
  return async function* interactions(options, cfg) {
    const route = isGoogleApiModel(options.model) ? 'google-generative-ai' : 'google-vertex'
    const requestController = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, requestController.signal]) : requestController.signal
    let tracker, durable, claim, logicalIdentity, complete = false, usage, firstInput, firstCached, hopIndex = 0, activeHopIndex = 0
    let finalOutcome = 'incomplete', finalError, exitReason = 'consumer-abandoned'
    let originalPromptClosed = false, firstModelOutputStopped = false, hasAuthoritativeInitialInput = false, pendingBackoffMs = 0
    let nextCreateTrigger = 'interaction-create'
    const modelOutputs = new Set()
    const isNonNegInt = v => Number.isSafeInteger(v) && v >= 0
    const resetObservedUsage = () => {
      usage = undefined
      firstInput = undefined
      firstCached = undefined
      originalPromptClosed = false
      firstModelOutputStopped = false
      hasAuthoritativeInitialInput = false
      modelOutputs.clear()
    }
    const captureObservedSnapshot = () => ({
      firstInput,
      firstCached,
      firstModelOutputStopped,
      originalPromptClosed,
      hasAuthoritativeInitialInput,
      modelOutputs: [...modelOutputs],
      committedUsage: usage ? { ...usage } : undefined,
    })
    const restoreObservedSnapshot = snap => {
      if (!snap) return
      firstInput = snap.firstInput
      firstCached = snap.firstCached
      firstModelOutputStopped = snap.firstModelOutputStopped
      originalPromptClosed = snap.originalPromptClosed
      hasAuthoritativeInitialInput = Boolean(snap.hasAuthoritativeInitialInput)
      modelOutputs.clear()
      for (const idx of snap.modelOutputs) modelOutputs.add(idx)
      usage = snap.committedUsage ? { ...snap.committedUsage } : undefined
    }
    const observed = event => {
      const type = event.event_type ?? event.type
      if (type === 'step.start' && event.step?.type === 'model_output') {
        // The original prompt closes only when the next model_output step opens,
        // which is the cross-hop (64K continuation) marker. A single-hop reply
        // stops its model_output first and then reports its one and only usage on
        // the following interaction.requires_action / interaction.completed; a
        // function_call step of the same hop must not close it early, or that
        // unique first-hop watermark would be discarded.
        if (firstModelOutputStopped) originalPromptClosed = true
        modelOutputs.add(event.index)
      }
      const u = event.interaction?.usage ?? event.usage ?? event.metadata?.total_usage
      if (u && typeof u === 'object') {
        const prevInitial = isNonNegInt(usage?.initial_input_tokens) ? usage.initial_input_tokens : undefined
        usage = { ...usage, ...u }
        if (prevInitial !== undefined && !isNonNegInt(usage.initial_input_tokens)) {
          usage.initial_input_tokens = prevInitial
        }
        const hasInitial = isNonNegInt(u.initial_input_tokens)
        const hasTotalInput = isNonNegInt(u.total_input_tokens)
        const hasTotalCached = isNonNegInt(u.total_cached_tokens)
        if (hasInitial) {
          // Official usage.initial_input_tokens is authoritative for the first-hop
          // input watermark even when originalPromptClosed is already true (e.g.,
          // multi-hop long decode emitting usage only on the terminal event).
          firstInput = u.initial_input_tokens
          hasAuthoritativeInitialInput = true
          const isCumulativeMultiStep = originalPromptClosed || (hasTotalInput && u.total_input_tokens > u.initial_input_tokens)
          if (hasTotalCached && u.total_cached_tokens === 0) {
            if (firstCached === undefined || !isCumulativeMultiStep) firstCached = 0
          } else if (!isCumulativeMultiStep) {
            if (hasTotalCached && u.total_cached_tokens <= firstInput) firstCached = u.total_cached_tokens
            else if (firstCached === undefined) {
              firstCached = isNonNegInt(usage.total_cached_tokens) && usage.total_cached_tokens <= firstInput ? usage.total_cached_tokens : 0
            }
          } else if (firstCached !== undefined && firstCached > firstInput) {
            firstCached = undefined
          }
        } else if (!originalPromptClosed && !hasAuthoritativeInitialInput) {
          // The first-hop watermark is only captured before the original prompt
          // output closes; later 64K hops report cumulative inputs that must never
          // overwrite it. A single-hop reply without model_output keeps it open.
          // A legitimate zero input watermark is still a first-hop observation.
          if (hasTotalInput) firstInput = u.total_input_tokens
          if (firstInput !== undefined) {
            if (hasTotalCached) firstCached = u.total_cached_tokens
            else if (firstCached === undefined) firstCached = isNonNegInt(usage.total_cached_tokens) ? usage.total_cached_tokens : 0
          }
        }
      }
      if (type === 'step.stop' && modelOutputs.has(event.index)) firstModelOutputStopped = true
    }
    const safeCount = v => Number.isSafeInteger(v) && v >= 0 ? v : 0
    const unattributedNonInputTokens = () => {
      if (!usage || !Number.isSafeInteger(usage.total_tokens) || usage.total_tokens < 0) return 0
      const reportedInput = Number.isSafeInteger(usage.total_input_tokens) && usage.total_input_tokens >= 0
        ? usage.total_input_tokens
        : (firstInput ?? 0)
      const attributedNonInput = safeCount(usage.total_output_tokens) + safeCount(usage.total_thought_tokens) + safeCount(usage.total_tool_use_tokens)
      return Math.max(0, (usage.total_tokens - reportedInput) - attributedNonInput)
    }
    const recordUsage = () => {
      // Only an observed first-hop input watermark may become a context value.
      // Without one, later hops report cumulative inputs and a single-hop reply
      // may report output tokens alone: an unknown input stays unknown instead of
      // being recorded as a known zero.
      const toolUse = safeCount(usage?.total_tool_use_tokens)
      const knownInitialInput = firstInput !== undefined ? firstInput + toolUse : undefined
      const knownInitialCache = firstInput !== undefined ? firstCached : undefined
      tracker?.recordTokenUsage({
        reportedInputTokens: knownInitialInput,
        reportedCacheTokens: knownInitialCache,
        outputTokens: usage?.total_output_tokens,
        thoughtsTokens: usage?.total_thought_tokens,
        totalTokens: knownInitialInput !== undefined && usage ? knownInitialInput + safeCount(usage.total_output_tokens) + safeCount(usage.total_thought_tokens) + unattributedNonInputTokens() : undefined,
        billedOutputTokens: usage?.total_output_tokens,
        billedThoughtsTokens: usage?.total_thought_tokens,
        billedToolTokens: toolUse,
        billedPromptTokens: usage?.total_input_tokens,
        billedCachedTokens: safeCount(usage?.total_cached_tokens),
        billedTotalTokens: usage?.total_tokens,
      })
    }
    try {
      signal.throwIfAborted()
      const upstreamModel = officialUpstreamModel(options.model)
      const controls = assertInteractionOptions(options, cfg, route)
      const servicePolicy = resolveServicePolicy(cfg, route, 'interactions')
      if (cfg.interactionsBackground) taskHub?.requireReady()
      if (cfg.interactionsBackground && !taskHub) throw new Error('Background recovery storage is not configured.')
      const routes = getRoutes(cfg)
      const connection = await createGoogleConnection(GoogleGenAI, {
        route,
        resolveSecret,
        apiKeyEnv: routes.googleApiKeyEnv,
        baseURL: route === 'google-vertex' ? routes.vertexBaseUrl : routes.googleBaseUrl,
        onResponse: receipt => { if (route === 'google-generative-ai' && receipt.operation === 'create') tracker?.recordServiceTier(receipt.serviceTier, 'response-header') },
        onErrorBody: (_status, parsedJson, meta) => {
          if (
            cfg.retainRawResponses &&
            activeHopIndex > 0 &&
            meta?.stream === true &&
            (meta?.operation === 'create' || meta?.operation === 'get')
          ) {
            tracker?.observeResponse('interaction-error', activeHopIndex, parsedJson)
          }
        },
      })
      tracker = createArgonDiagnosticTracker({ route, model: options.model, protocol: 'interactions', background: cfg.interactionsBackground, apiVersion: connection.apiVersion, thinkingLevel: controls.reasoning.toUpperCase(), longDecode: controls.maxTokens > 65536, maxTokens: controls.maxTokens, sessionId: options.sessionId, requestedServiceTier: servicePolicy.tier }, recordDiagnostic, { responseHub, retainRawResponses: cfg.retainRawResponses })
      tracker?.setApiVersion(connection.apiVersion)
      const observe = async (operation, args, trigger, hopSignal) => {
        // A reconnect hint observed by the stream belongs to the next resume or retry hop.
        const backoffDelayMs = trigger === 'interaction-create' || trigger === 'retry-original' ? 0 : pendingBackoffMs
        pendingBackoffMs = 0
        const currentHop = ++hopIndex
        const hop = tracker?.beginHop({ hopIndex: currentHop, trigger, usedContinuationToken: trigger === 'interaction-resume', backoffDelayMs, body: operation === 'create' ? JSON.stringify(args[0]) : undefined })
        let status, hopUsage
        const recordHopUsage = response => {
          const u = response?.interaction?.usage ?? response?.usage ?? response?.metadata?.total_usage
          if (!u || typeof u !== 'object') return
          hopUsage = { ...hopUsage, ...u }
          hop?.recordTokenUsage({
            promptTokens: hopUsage.total_input_tokens,
            cachedTokens: hopUsage.total_cached_tokens,
            outputTokens: hopUsage.total_output_tokens,
            thoughtsTokens: hopUsage.total_thought_tokens,
            totalTokens: hopUsage.total_tokens,
          })
        }
        activeHopIndex = currentHop
        try {
          const response = await (durable ?? connection.transport)[operation](...args)
          if (!response?.[Symbol.asyncIterator]) {
            if (activeHopIndex === currentHop) activeHopIndex = 0
            tracker?.observeResponse('interaction-object', currentHop, response)
            recordHopUsage(response)
            hop?.finish({ finishReason: terminalStates.has(response?.status) ? response.status.toUpperCase() : undefined })
            return response
          }
          return (async function* () {
            try {
              for await (const event of response) {
                tracker?.observeResponse('interaction-event', currentHop, event)
                recordHopUsage(event)
                // Dedicated 2026-05-20 terminal lifecycle events imply their own state.
                const eventType = event.event_type ?? event.type
                const impliedStatus = eventType === 'interaction.completed' ? 'completed' : eventType === 'interaction.requires_action' ? 'requires_action' : eventType === 'interaction.failed' ? 'failed' : eventType === 'interaction.cancelled' ? 'cancelled' : eventType === 'interaction.incomplete' ? 'incomplete' : eventType === 'interaction.budget_exceeded' ? 'budget_exceeded' : undefined
                status = event.interaction?.status ?? event.status ?? impliedStatus ?? status
                hop?.onChunk({ status: 200, hasCheckpoint: Boolean(event.event_id), finishReason: terminalStates.has(status) ? status.toUpperCase() : undefined })
                yield event
              }
              hop?.finish({ finishReason: terminalStates.has(status) ? status.toUpperCase() : undefined })
            } catch (error) {
              const hopError = !signal.aborted && hopSignal?.aborted && hopSignal.reason?.code === 'STREAM_PHASE_TIMEOUT' ? hopSignal.reason : error
              hop?.finish({ error: hopError, aborted: signal.aborted })
              throw error
            }
            finally {
              if (activeHopIndex === currentHop) activeHopIndex = 0
              const hopError = !terminalStates.has(status) && hopSignal?.aborted && !signal.aborted && hopSignal.reason?.code === 'STREAM_PHASE_TIMEOUT' ? hopSignal.reason : undefined
              hop?.finish({ ...(hopError ? { error: hopError } : {}), aborted: signal.aborted, finishReason: terminalStates.has(status) ? status.toUpperCase() : undefined })
            }
          })()
        } catch (error) {
          if (activeHopIndex === currentHop) activeHopIndex = 0
          const hopError = !signal.aborted && hopSignal?.aborted && hopSignal.reason?.code === 'STREAM_PHASE_TIMEOUT' ? hopSignal.reason : error
          hop?.finish({ error: hopError, aborted: signal.aborted })
          throw error
        }
      }
      const transport = {
        async create(body, requestOptions) {
          const trigger = nextCreateTrigger
          nextCreateTrigger = 'interaction-create'
          if (trigger !== 'interaction-create') resetObservedUsage()
          const hopSignal = requestOptions?.signal ? AbortSignal.any([signal, requestOptions.signal]) : signal
          if (cfg.interactionsBackground) {
            // Pin durable logical identity to the initial request body so a
            // validated -> auto fallback shares the same recovery handle on cold restart.
            if (!logicalIdentity) {
              logicalIdentity = taskHub.identity({ sessionId: options.sessionId, purpose: options.purpose, endpoint: connection.endpoint, principalHash: connection.principalHash, body })
            }
            if (!claim) {
              claim = taskHub.claim(logicalIdentity.key, requestController, logicalIdentity.sessionHash)
            }
            if (!durable) {
              durable = durableInteractionTransport(connection.transport, taskHub, logicalIdentity, { signal })
            }
          }
          return observe('create', [body, { ...requestOptions, signal: hopSignal }], trigger, hopSignal)
        },
        get(id, requestOptions) {
          const hopSignal = requestOptions?.signal ? AbortSignal.any([signal, requestOptions.signal]) : signal
          return observe('get', [id, { ...requestOptions, signal: hopSignal }], 'interaction-resume', hopSignal)
        },
        cancel(id, requestOptions) { return (durable ?? connection.transport).cancel(id, requestOptions) },
      }
      const resolveImage = async block => {
        const ref = block.attachment
        if (!ref) throw new Error('Interactions image has no durable attachment reference.')
        const target = interactionImageRequestTarget(ref)
        const attachments = ctx.get('attachments')
        if (!attachments) throw new Error('Image attachment service is unavailable.')
        const image = await attachments.readImageRequest(ref, target, signal)
        return { type: 'image', mime_type: image.mediaType, data: Buffer.from(image.data).toString('base64') }
      }
      const messages = options.messages.map(message => ({ ...message, content: message.content.map(block => {
        if (block.type === 'file') return { type: 'text', text: ctx.llm.fileRequestText(block.attachment) }
        if (block.type === 'image' && block.offloaded) return { type: 'text', text: '[Image offloaded from this request by the host.]' }
        return block
      }) }))
      const { streamInteractions } = await import('./interactions.js')
      const resolveToolSlices = fileSliceHub
        ? entriesOrIds => {
            if (route !== 'google-generative-ai' || connection.apiVersion === 'v1') return new Map()
            const liveCfg = typeof getLiveConfig === 'function' ? getLiveConfig() : cfg
            const allowGeminiFilesApi = liveCfg?.allowGeminiFilesApi === true
            const endpointBase = filesBaseEndpoint({ baseURL: routes?.googleBaseUrl })
            const isEntries = Array.isArray(entriesOrIds) && entriesOrIds.length > 0 && typeof entriesOrIds[0] === 'object'
            return fileSliceHub.resolveForRequest({
              sessionId: options.sessionId,
              route,
              principalHash: connection.principalHash,
              endpointBase,
              allowGeminiFilesApi,
              protocol: 'interactions',
              ...(isEntries ? { entries: entriesOrIds } : { toolCallIds: entriesOrIds }),
            })
          }
        : undefined
      for await (const chunk of streamInteractions({ ...options, maxTokens: controls.maxTokens, messages, signal }, { route, upstreamModel, apiVersion: connection.apiVersion, ...controls, longDecode: cfg.longDecode, interactionsToolRetrieval: cfg.interactionsToolRetrieval, ...(options.phaseTimeouts ? { phaseTimeouts: options.phaseTimeouts } : {}), serviceTier: route === 'google-generative-ai' ? servicePolicy.tier : undefined, background: cfg.interactionsBackground, store: cfg.allowInteractionStorage, transport, resolveImage, ...(resolveToolSlices ? { resolveToolSlices } : {}), structuredOutput, onEvent: observed, onCaptureSnapshot: captureObservedSnapshot, onRestoreSnapshot: restoreObservedSnapshot, onResetObserver: resetObservedUsage, onReconnectDelay: ms => { pendingBackoffMs = ms }, onCreateRetry: ({ trigger }) => { nextCreateTrigger = trigger }, onTerminal: () => { complete = true }, onExit: reason => { exitReason = reason } })) {
        if (chunk.type === 'usage') {
          recordUsage()
          // Only an observed first-hop input watermark can be normalized for the
          // host. Without one, neither cumulative cross-hop inputs nor a missing
          // single-hop input may be yielded: a fabricated zero would silently
          // understate the context. The observed values survive in billed fields.
          if (firstInput !== undefined) {
            const outputTokensCount = safeCount(usage?.total_output_tokens)
            const thoughtTokensCount = safeCount(usage?.total_thought_tokens)
            const toolUseTokensCount = safeCount(usage?.total_tool_use_tokens)
            const output = outputTokensCount + thoughtTokensCount
            const effectiveCache = firstCached ?? 0
            yield { ...chunk, usage: { ...chunk.usage, inputTokens: Math.max(0, firstInput - effectiveCache) + toolUseTokensCount, cacheReadTokens: effectiveCache, outputTokens: output, reasoningTokens: thoughtTokensCount, totalTokens: firstInput + output + toolUseTokensCount + unattributedNonInputTokens() } }
          }
          continue
        }
        if (chunk.type === 'finish') {
          complete ||= ['stop','tool-calls','max-tokens'].includes(chunk.reason.kind)
          recordUsage()
          finalOutcome = chunk.reason.kind === 'stop' ? 'done' : chunk.reason.kind
          finalError = chunk.reason.failure
        }
        yield chunk
      }
    } catch (error) {
      exitReason = interactionExitReason(error, signal)
      const kind = ['user-stop', 'host-shutdown'].includes(exitReason) ? 'aborted' : 'error'
      recordUsage()
      finalOutcome = kind
      finalError = error
      yield { type: 'finish', reason: { kind, failure: { code: kind === 'aborted' ? 'ABORTED' : 'ARGON_INTERACTIONS', message: error.message, ...(error.status ? { status: error.status } : {}) } } }
    } finally {
      try { await durable?.finish({ complete, reason: exitReason }) } catch { ctx.logger?.warn?.('Gemini 4 Adapter remote cancellation remains unresolved; its recovery handle was retained.') }
      claim?.release()
      recordUsage()
      if (durable) tracker?.setRemoteCancellation(durable.cancellationState)
      tracker?.finishStream({ outcome: signal.aborted && finalOutcome === 'incomplete' ? 'aborted' : finalOutcome, error: finalError })
      tracker?.finalize(signal.aborted)
    }
  }
}
