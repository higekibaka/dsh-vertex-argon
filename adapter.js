import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { shared } from './runtime.js'
import { createArgonDiagnosticTracker } from './diagnostics.js'
import { createInteractionsHandler } from './interaction-adapter.js'
import { interactionImageRequestTarget } from './interaction-image.js'
import { SERVICE_TIERS, resolveServicePolicy, mergeServiceHeaders } from './service-level.js'
import {
  generateContentHistory,
  resolveOfficialGemini4Model,
  isGoogleApiModel,
  officialUpstreamModel as resolveOfficialUpstreamModel,
  resolveGemini4ReasoningLevel,
  defaultReasoningForModel,
  canonicalizeJsonKeys,
  TOOL_RETRIEVAL_MODES,
  DEFAULT_TOOL_RETRIEVAL_MODE,
  supportsInteractionsMidConvoUpdate,
  supportsInteractionsToolRetrieval,
} from './interactions-input.js'
export { isGoogleApiModel, canonicalizeJsonKeys, TOOL_RETRIEVAL_MODES, DEFAULT_TOOL_RETRIEVAL_MODE, supportsInteractionsMidConvoUpdate, supportsInteractionsToolRetrieval } from './interactions-input.js'
import { createGoogleSignatureBridge } from './google-signatures.js'
import { createInteractionQuery } from './interaction-query.js'
import { interactionsEndpoint, inferInteractionsApiVersion } from './interaction-transport.js'
import { assertPreparedStructuredOutput } from './structured-output.js'
import { continueArgonRequestStream, STREAM_READ_TIMEOUT_MS, LONG_DECODE_SYMBOL as ARGON_LONG_DECODE_SYMBOL } from './generate-content.js'
import { geminiApiPrincipalHash, filesBaseEndpoint } from './files-transport.js'
import { SLICE_TOOL_NAME } from './file-slicing.js'
export { MAX_CONTINUATION_HOPS, RECONNECT_INITIAL_DELAY_MS, RECONNECT_MAX_DELAY_MS, RECONNECT_JITTER_RATIO, computeReconnectDelayMs } from './generate-content.js'
const { LlmAdapter, LlmError, resolveRetryPolicy, resolveImageAttachmentAccess } = await shared('@deepseek-ai/dsh-llm')
const { PiAiAdapter } = await shared('@deepseek-ai/dsh-llm-pi-ai')
const { launchEnvironmentOf } = await shared('@deepseek-ai/dsh-launch-environment')
const { googleVertexProvider } = await shared('@earendil-works/pi-ai/providers/google-vertex')
const { googleProvider } = await shared('@earendil-works/pi-ai/providers/google')
const { GoogleGenAI } = await shared('@google/genai')

export const PROVIDER = 'google-vertex-argon'
export const NATIVE_PROVIDER = 'google-vertex'
/** @deprecated Gemini 4 Argon is deprecated; retained for backward-compatible alias routing to Carbon. */
export const MODEL = 'gemini-4-argon'
/** @deprecated Gemini 4 Argon (Gemini API) is deprecated; retained for backward-compatible alias routing to Carbon. */
export const GOOGLE_API_MODEL = 'gemini-4-argon-google'
export const CARBON_MODEL = 'gemini-4-carbon'
export const GOOGLE_API_CARBON_MODEL = 'gemini-4-carbon-google'
export const HYDROGEN_MODEL = 'gemini-4-hydrogen'
export const GOOGLE_API_HYDROGEN_MODEL = 'gemini-4-hydrogen-google'
export const NEON_MODEL = 'gemini-4-neon'
export const GOOGLE_API_NEON_MODEL = 'gemini-4-neon-google'
/** 官方直连（Vertex AI / Gemini API）对应的上游模型 ID；空值与已弃用 Argon 均路由至 Carbon，未知非空模型报错。 */
export function officialUpstreamModel(modelId) {
  return resolveOfficialUpstreamModel(modelId, {
    createError: (message, code) => new LlmError(message, code),
  })
}
export const LEVELS = ['low', 'medium', 'high']
/**
 * Gemini 4 Hydrogen 与 Neon 支持的第四档 xhigh（官方默认 high）。
 * Argon / Carbon 的允许集合必须严格维持三档，绝不泄漏 xhigh。
 */
export const HYDROGEN_LEVELS = ['low', 'medium', 'high', 'xhigh']
export const MAX_SINGLE_CALL_TOKENS = 65536
export const MAX_LONG_DECODE_TOKENS = 1048576
const COMPACTION_HEADROOM_FLOOR = 131072
const MAX_TOKENS_CEILING = Symbol('argonMaxTokensCeiling')
const ENV_KEYS = ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_CLOUD_API_KEY']
const DEFAULT_THINKING_MAP = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null }
/** Hydrogen 与 Neon 的档位映射：把 xhigh 放行到 thinkingConfig。 */
const HYDROGEN_THINKING_MAP = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null }

/** Hydrogen 模型 ID 判定：同时识别 `gemini-4-hydrogen` 与 `gemini-4-hydrogen-google`（可带 models/ 前缀）。 */
export function isHydrogenModel(modelId) {
  return resolveOfficialGemini4Model(modelId)?.family === 'hydrogen'
}

/** Neon 模型 ID 判定：同时识别 `gemini-4-neon` 与 `gemini-4-neon-google`（可带 models/ 前缀）。 */
export function isNeonModel(modelId) {
  return resolveOfficialGemini4Model(modelId)?.family === 'neon'
}

/** 判断模型是否支持 xhigh 第四档思考（Hydrogen 与 Neon）。 */
export function supportsXhighReasoning(modelId) {
  return resolveOfficialGemini4Model(modelId)?.supportsXhigh ?? false
}

/** 模型对应的合法思考档位集合：Hydrogen 与 Neon 放行 xhigh。 */
export function levelsForModel(modelId) {
  return supportsXhighReasoning(modelId) ? HYDROGEN_LEVELS : LEVELS
}

/** 模型对应的档位映射表：Hydrogen 与 Neon 放行 xhigh，其余模型仍为 null。 */
export function thinkingLevelMapFor(modelId) {
  return supportsXhighReasoning(modelId) ? HYDROGEN_THINKING_MAP : DEFAULT_THINKING_MAP
}

function assertPlainRequestOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new LlmError('Request options must be a plain object.', 'INVALID_REQUEST')
  }
  return options
}

function validateExplicitReasoningFields(options, modelId, fallback = 'medium') {
  const result = resolveGemini4ReasoningLevel(options, modelId, fallback)
  if (!result.ok) {
    if (result.errorType === 'conflict') {
      throw new LlmError(
        `Model ${modelId ?? CARBON_MODEL} received conflicting reasoning (${result.reasoning}) and reasoningEffort (${result.reasoningEffort}).`,
        'INVALID_REQUEST',
      )
    }
    throw new LlmError(
      `Model ${modelId ?? CARBON_MODEL} does not support reasoning effort "${String(result.effort)}".`,
      'UNSUPPORTED_REASONING_EFFORT',
    )
  }
  return result
}

// The host's agent/request hook already narrows 'max' to 'high'. Direct adapter
// callers (advisor tools calling adapter.stream / prepareCall().stream) bypass
// that hook, so the same narrowing has to happen at this boundary too.
export function narrowMaxReasoning(options, modelId = options?.model) {
  if (!options || typeof options !== 'object') return options
  const validInputs = new Set([...levelsForModel(modelId), 'max'])
  const normalize = value => (value === undefined ? undefined : typeof value === 'string' && validInputs.has(value.toLowerCase()) ? value.toLowerCase() : null)
  const reasoning = normalize(options.reasoning)
  const effort = normalize(options.reasoningEffort)
  if (reasoning === null || effort === null) return options
  if (reasoning !== 'max' && effort !== 'max') return options
  // Hydrogen 与 Neon 的最高档是 xhigh；其余模型仍是 high。
  const ceiling = supportsXhighReasoning(modelId) ? 'xhigh' : 'high'
  return { ...options, reasoning: ceiling, reasoningEffort: ceiling }
}

export function syncGemini4ReasoningOptions(options, modelId = options?.model) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return options
  if (options.reasoning === undefined && options.reasoningEffort === undefined) return options
  const result = resolveGemini4ReasoningLevel(options, modelId)
  if (!result.ok) return options
  return { ...options, reasoning: result.level, reasoningEffort: result.level }
}

function mapLegacyArgonAlias(provider, model) {
  if (provider !== PROVIDER) return model
  const resolved = resolveOfficialGemini4Model(model)
  if (!resolved?.deprecated) return model
  return resolved.isGoogleApi ? GOOGLE_API_CARBON_MODEL : CARBON_MODEL
}

/**
 * Reconcile `reasoning` against a step selection the host has already fixed.
 *
 * The agent loop derives every step's request from the session log, then pins
 * `provider`/`model`/`reasoningEffort` to the recorded selection and rejects any
 * `agent/request` listener that returns a different pair ("use agent.model.select()
 * before step preparation"). `requestProposal()` only strips the fields listed in
 * `adapterDefaults` — it drops an adapter-derived `reasoningEffort` but never
 * `reasoning`, so a `reasoning` this plugin wrote survives into every later step.
 * Leaving it there desynchronizes the two fields the moment the user picks another
 * level: the stale `reasoning` contradicts the fresh `reasoningEffort`, which
 * `resolveGemini4ReasoningLevel` reports as an explicit conflict.
 *
 * So this hook may not echo a level back into `reasoningEffort`. It only makes
 * `reasoning` agree with whatever the host pinned, and clears it when the host
 * pinned nothing so the adapter default applies. Both cases keep `reasoningEffort`
 * byte-identical to the selection, which is what the loop re-checks.
 * @param options - config proposed by the loop for this step.
 * @param modelId - exact model id the step dispatches to.
 * @returns Options whose `reasoningEffort` is untouched and whose `reasoning` agrees with it.
 */
export function reconcileGemini4ReasoningSelection(options, modelId = options?.model) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return options
  const hasReasoning = options.reasoning !== undefined
  if (options.reasoningEffort === undefined) {
    // The selection pinned no level, so the adapter default must reach the wire.
    if (!hasReasoning) return options
    const { reasoning: _stale, ...rest } = options
    return rest
  }
  const result = resolveGemini4ReasoningLevel(options, modelId)
  // 'max' is not a selectable effort (the model advertises low/medium/high[/xhigh]),
  // so conformance keeps narrowing it here; a real selection is never 'max'.
  const narrowed = typeof options.reasoningEffort === 'string' && options.reasoningEffort.toLowerCase() === 'max'
  if (narrowed) return result.ok ? { ...options, reasoning: result.level, reasoningEffort: result.level } : options
  // Otherwise the step selection owns `reasoningEffort`: only make `reasoning` agree
  // with it, and never echo a level back into the pinned field.
  const pinned = resolveGemini4ReasoningLevel({ reasoningEffort: options.reasoningEffort }, modelId)
  if (!pinned.ok) return options
  if (options.reasoning === pinned.level) return options
  return { ...options, reasoning: pinned.level }
}

function pinPreparedOptions(options, expectedProvider, expectedModel, canonicalTargetModel = expectedModel) {
  assertPlainRequestOptions(options)
  if (expectedProvider !== undefined && options.provider !== undefined && options.provider !== expectedProvider) {
    throw new LlmError('Prepared stream provider mismatch.', 'INVALID_REQUEST')
  }
  if (
    expectedModel !== undefined &&
    options.model !== undefined &&
    options.model !== expectedModel &&
    options.model !== canonicalTargetModel
  ) {
    throw new LlmError('Prepared stream model mismatch.', 'INVALID_REQUEST')
  }
  return expectedProvider !== undefined && canonicalTargetModel !== undefined
    ? { ...options, provider: expectedProvider, model: canonicalTargetModel }
    : options
}
function preparePinnedStreamOptions(options, expectedProvider, expectedModel, canonicalTargetModel = expectedModel) {
  const pinned = pinPreparedOptions(options, expectedProvider, expectedModel, canonicalTargetModel)
  const targetModel = pinned.model ?? canonicalTargetModel
  validateExplicitReasoningFields(pinned, targetModel)
  return syncGemini4ReasoningOptions(pinned, targetModel)
}

const readVal = v => (v && typeof v === 'object' && typeof v.get === 'function') ? v.get() : v

export function isGemini4Model(model) {
  return Boolean(
    model &&
    typeof model.id === 'string' &&
    /^(?:models\/)?gemini-4\b/i.test(model.id) &&
    (model.api === 'google-vertex' || model.api === 'google-generative-ai'),
  )
}

function googleKeyEnvironment(value) {
  const name = typeof value === 'string' ? value.trim() : ''
  return name || 'GOOGLE_API_KEY'
}

export function detectPiAiArgonRoutes(ctx, explicitRoutes) {
  if (explicitRoutes && typeof explicitRoutes === 'object') {
    const hasVertexHydrogen = Boolean(explicitRoutes.hasVertexHydrogen)
    const hasGoogleHydrogen = Boolean(explicitRoutes.hasGoogleHydrogen)
    const hasVertexNeon = Boolean(explicitRoutes.hasVertexNeon)
    const hasGoogleNeon = Boolean(explicitRoutes.hasGoogleNeon)
    const hasExplicitVertexModel =
      explicitRoutes.hasVertexCarbon !== undefined || hasVertexHydrogen || hasVertexNeon
    const hasVertexCarbon = explicitRoutes.hasVertexCarbon !== undefined
      ? Boolean(explicitRoutes.hasVertexCarbon)
      : (explicitRoutes.hasVertexArgon === true
          ? true
          : (explicitRoutes.hasVertex !== undefined
              ? Boolean(explicitRoutes.hasVertex)
              : !hasExplicitVertexModel))
    const hasGoogleCarbon = explicitRoutes.hasGoogleCarbon !== undefined
      ? Boolean(explicitRoutes.hasGoogleCarbon)
      : (explicitRoutes.hasGoogleArgon === true || Boolean(explicitRoutes.hasGoogle))
    return {
      hasVertex: hasVertexCarbon || hasVertexHydrogen || hasVertexNeon,
      hasGoogle: hasGoogleCarbon || hasGoogleHydrogen || hasGoogleNeon,
      hasVertexCarbon,
      hasGoogleCarbon,
      hasVertexHydrogen,
      hasGoogleHydrogen,
      hasVertexNeon,
      hasGoogleNeon,
      googleApiKeyEnv: googleKeyEnvironment(explicitRoutes.googleApiKeyEnv),
      googleBaseUrl: explicitRoutes.googleBaseUrl,
      vertexBaseUrl: explicitRoutes.vertexBaseUrl,
    }
  }
  try {
    const entries = ctx?.get?.('configEditor')?.entries?.() ?? ctx?.root?.loader?.entries?.() ?? []
    for (const entry of entries) {
      if (entry?.options?.id !== 'llm-pi-ai' && entry?.options?.name !== '@deepseek-ai/dsh-llm-pi-ai') continue
      const providers = readVal(entry?.fiber?.config?.providers) ?? readVal(entry?.options?.config?.providers) ?? {}
      const googleCfg = providers?.google
      const vertexCfg = providers?.['google-vertex']
      const hasModel = (list, re) => Array.isArray(list) && list.some(m => re.test(String(readVal(m?.id) ?? '')))
      const googleModels = readVal(googleCfg?.models)
      const vertexModels = readVal(vertexCfg?.models)
      // Legacy gemini-4-argon entries in native host config enable same-route Carbon
      // without re-registering deprecated Argon in getProfiles().
      const hasGoogleCarbon = hasModel(googleModels, /^(?:models\/)?gemini-4-(?:carbon|argon)$/i)
      const hasVertexCarbon = hasModel(vertexModels, /^(?:models\/)?gemini-4-(?:carbon|argon)$/i)
      const hasGoogleHydrogen = hasModel(googleModels, /^(?:models\/)?gemini-4-hydrogen$/i)
      const hasVertexHydrogen = hasModel(vertexModels, /^(?:models\/)?gemini-4-hydrogen$/i)
      const hasGoogleNeon = hasModel(googleModels, /^(?:models\/)?gemini-4-neon$/i)
      const hasVertexNeon = hasModel(vertexModels, /^(?:models\/)?gemini-4-neon$/i)
      const hasGoogle = hasGoogleCarbon || hasGoogleHydrogen || hasGoogleNeon
      const hasVertex = hasVertexCarbon || hasVertexHydrogen || hasVertexNeon || !hasGoogle
      return {
        hasVertex,
        hasGoogle,
        hasVertexCarbon: hasVertexCarbon || (!hasGoogle && !hasVertexHydrogen && !hasVertexNeon),
        hasGoogleCarbon,
        hasVertexHydrogen,
        hasGoogleHydrogen,
        hasVertexNeon,
        hasGoogleNeon,
        googleApiKeyEnv: googleKeyEnvironment(readVal(googleCfg?.apiKeyEnv)),
        googleBaseUrl: readVal(googleCfg?.baseURL),
        vertexBaseUrl: readVal(vertexCfg?.baseURL),
      }
    }
  } catch {}
  return {
    hasVertex: true,
    hasGoogle: false,
    hasVertexCarbon: true,
    hasGoogleCarbon: false,
    hasVertexHydrogen: false,
    hasGoogleHydrogen: false,
    hasVertexNeon: false,
    hasGoogleNeon: false,
    googleApiKeyEnv: 'GOOGLE_API_KEY',
  }
}

const TRANSIENT_GEMINI_STOP_RE = /(?:Unhandled stop reason:\s*(?:MALFORMED_RESPONSE|MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL|TOO_MANY_TOOL_CALLS)|Provider stopped with:\s*(?:MALFORMED_RESPONSE|MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL|OTHER|FINISH_REASON_UNSPECIFIED))/i
const AUTO_TOOL_MODE_TTL_MS = 180_000
const autoToolModeFallbacks = new Map()

function retryKeyOf(requestModel, context, options) {
  const tail = context?.messages?.at?.(-1)
  const tailHint = typeof tail?.content === 'string' ? tail.content.slice(0, 160) : JSON.stringify(tail?.content ?? '').slice(0, 160)
  return `${options?.sessionId ?? 'anon'}:${requestModel?.id ?? ''}:${context?.messages?.length ?? 0}:${tailHint}`
}

function markAutoToolModeFallback(key) {
  if (!key) return
  if (autoToolModeFallbacks.size >= 256) autoToolModeFallbacks.delete(autoToolModeFallbacks.keys().next().value)
  autoToolModeFallbacks.set(key, Date.now())
}

function shouldFallbackToAutoToolMode(key) {
  const ts = key ? autoToolModeFallbacks.get(key) : undefined
  if (ts === undefined) return false
  if (Date.now() - ts > AUTO_TOOL_MODE_TTL_MS) {
    autoToolModeFallbacks.delete(key)
    return false
  }
  return true
}

function clearAutoToolModeFallback(key) {
  if (key) autoToolModeFallbacks.delete(key)
}

let apiClientProtoRef = null
let apiClientPatch = null
const apiClientLeases = new Set()

function getApiClientPrototype() {
  if (apiClientProtoRef) return apiClientProtoRef
  try {
    const probe = new GoogleGenAI({ apiKey: 'argon-probe' })
    if (probe?.apiClient) {
      apiClientProtoRef = Object.getPrototypeOf(probe.apiClient)
    }
  } catch {}
  return apiClientProtoRef
}

function isGemini4ApiClientPatched() {
  return Boolean(apiClientPatch?.isActive?.())
}

export function ensureGemini4ApiClientPatch({ lease = false } = {}) {
  const proto = getApiClientPrototype()
  if (!proto || typeof proto.requestStream !== 'function') return () => {}
  if (apiClientPatch && apiClientPatch.isActive()) {
    const patch = apiClientPatch
    if (lease) {
      const token = Symbol('argonApiClientLease')
      apiClientLeases.add(token)
      return () => {
        if (!apiClientLeases.delete(token)) return
        patch.maybeDispose()
      }
    }
    return patch.disposeUnowned
  }
  const orig = proto.requestStream
  let active = true
  let unowned = !lease
  const token = lease ? Symbol('argonApiClientLease') : null
  if (token) apiClientLeases.add(token)
  function patchedRequestStream(request) {
    const meta = request?.httpOptions?.[ARGON_LONG_DECODE_SYMBOL]
    if (!active || !meta) return orig.call(this, request)
    return continueArgonRequestStream(this, orig, request, meta)
  }
  const deactivate = () => {
    if (!active) return
    active = false
    unowned = false
    apiClientLeases.clear()
    // A later wrapper belongs to its installer, even when it delegates to us.
    if (proto.requestStream === patchedRequestStream) proto.requestStream = orig
    if (apiClientPatch === patch) apiClientPatch = null
  }
  const patch = {
    isActive: () => active,
    disposeUnowned() {
      if (!active) return
      unowned = false
      if (apiClientLeases.size === 0) deactivate()
    },
    maybeDispose() {
      if (!active) return
      if (!unowned && apiClientLeases.size === 0) deactivate()
    },
  }
  proto.requestStream = patchedRequestStream
  apiClientPatch = patch
  if (lease) {
    return () => {
      if (!apiClientLeases.delete(token)) return
      patch.maybeDispose()
    }
  }
  return patch.disposeUnowned
}

function wrapGemini4Stream(rawStream, tracker, signal, retryKey) {
  if (!rawStream || typeof rawStream[Symbol.asyncIterator] !== 'function') return rawStream
  return {
    [Symbol.asyncIterator]: async function* () {
      try {
        for await (const event of rawStream) {
          if (event?.type === 'done') {
            clearAutoToolModeFallback(retryKey)
            const stop = event.message?.stopReason
            const outcome = stop === 'toolUse' ? 'tool-calls' : stop === 'length' ? 'max-tokens' : 'done'
            tracker?.finishStream({ outcome })
          } else if (event?.type === 'error') {
            const isTransient =
              typeof event?.error?.errorMessage === 'string' &&
              TRANSIENT_GEMINI_STOP_RE.test(event.error.errorMessage)
            if (isTransient || event?.error?.code === 'STREAM_PHASE_TIMEOUT' || /stream phase timed out/i.test(String(event?.error?.errorMessage ?? ''))) {
              markAutoToolModeFallback(retryKey)
            }
            tracker?.finishStream({
              outcome: signal?.aborted ? 'aborted' : 'error',
              error: event.error,
              transientFinishReason: isTransient,
            })
            if (isTransient) {
              yield {
                ...event,
                error: {
                  ...event.error,
                  errorMessage: `${event.error.errorMessage} (502 upstream transient finishReason)`,
                },
              }
              continue
            }
          }
          yield event
        }
      } catch (error) {
        if (error?.code === 'STREAM_PHASE_TIMEOUT' || /stream phase timed out/i.test(String(error?.message ?? ''))) {
          markAutoToolModeFallback(retryKey)
        }
        tracker?.finishStream({
          outcome: signal?.aborted ? 'aborted' : 'error',
          error,
        })
        throw error
      } finally {
        tracker?.finalize(Boolean(signal?.aborted))
      }
    },
    ...(typeof rawStream.result === 'function' ? { result: rawStream.result.bind(rawStream) } : {}),
  }
}

function routeCeilingFor(requestModel, longDecode = true) {
  return requestModel?.provider === PROVIDER
    ? (requestModel?.[MAX_TOKENS_CEILING] ?? MAX_LONG_DECODE_TOKENS)
    : (Number.isSafeInteger(requestModel?.maxTokens) && requestModel.maxTokens > 0
      ? Math.min(MAX_LONG_DECODE_TOKENS, requestModel.maxTokens)
      : (longDecode === false ? MAX_SINGLE_CALL_TOKENS : MAX_LONG_DECODE_TOKENS))
}

function isPlainObjectRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

const EXTRA_BODY_STRIPPED_KEYS = [
  'thinkingConfig',
  'thinking_config',
  'thinkingBudget',
  'thinking_budget',
  'thinkingLevel',
  'thinking_level',
  'reasoningEffort',
  'reasoning_effort',
  'includeThoughts',
  'include_thoughts',
  'temperature',
  'topP',
  'top_p',
  'topK',
  'top_k',
  'candidateCount',
  'candidate_count',
  'frequencyPenalty',
  'frequency_penalty',
  'presencePenalty',
  'presence_penalty',
  'cachedContent',
  'cached_content',
]

function sanitizeGemini4ExtraBody(extraBody) {
  if (extraBody === undefined) return extraBody
  if (!isPlainObjectRecord(extraBody)) {
    throw new LlmError('Gemini 4 httpOptions.extraBody must be a plain object.', 'INVALID_REQUEST')
  }
  const cleanExtraBody = { ...extraBody }
  for (const key of EXTRA_BODY_STRIPPED_KEYS) delete cleanExtraBody[key]
  for (const cfgKey of ['generationConfig', 'generation_config']) {
    if (!Object.hasOwn(cleanExtraBody, cfgKey) || cleanExtraBody[cfgKey] === undefined) continue
    if (!isPlainObjectRecord(cleanExtraBody[cfgKey])) {
      throw new LlmError(`Gemini 4 httpOptions.extraBody.${cfgKey} must be a plain object.`, 'INVALID_REQUEST')
    }
    const sub = { ...cleanExtraBody[cfgKey] }
    for (const key of EXTRA_BODY_STRIPPED_KEYS) delete sub[key]
    cleanExtraBody[cfgKey] = sub
  }
  return cleanExtraBody
}

function canonicalizeGenerateContentTools(tools) {
  if (!Array.isArray(tools)) return tools
  return tools.map(tool => {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool) || !Array.isArray(tool.functionDeclarations)) {
      return tool
    }
    return {
      ...tool,
      functionDeclarations: tool.functionDeclarations.map(decl => {
        if (!decl || typeof decl !== 'object' || Array.isArray(decl)) return decl
        const hasParams = Object.hasOwn(decl, 'parameters') && decl.parameters !== undefined
        const hasParamsSchema = Object.hasOwn(decl, 'parametersJsonSchema') && decl.parametersJsonSchema !== undefined
        if (!hasParams && !hasParamsSchema) return decl
        return {
          ...decl,
          ...(hasParams ? { parameters: canonicalizeJsonKeys(decl.parameters) } : {}),
          ...(hasParamsSchema ? { parametersJsonSchema: canonicalizeJsonKeys(decl.parametersJsonSchema) } : {}),
        }
      }),
    }
  })
}

function assertOutboundMaxOutputTokens(body, cleanConfig, extraBody, ceiling) {
  const locations = [
    cleanConfig?.maxOutputTokens,
    cleanConfig?.max_output_tokens,
    body?.maxOutputTokens,
    body?.max_output_tokens,
    body?.generationConfig?.maxOutputTokens,
    body?.generationConfig?.max_output_tokens,
    extraBody?.maxOutputTokens,
    extraBody?.max_output_tokens,
    extraBody?.generationConfig?.maxOutputTokens,
    extraBody?.generationConfig?.max_output_tokens,
    extraBody?.generation_config?.maxOutputTokens,
    extraBody?.generation_config?.max_output_tokens,
  ]
  for (const val of locations) {
    if (val !== undefined && (!Number.isSafeInteger(val) || val < 1 || val > ceiling)) {
      throw new LlmError(`Gemini 4 payload maxOutputTokens must be an integer between 1 and ${ceiling}.`, 'INVALID_REQUEST')
    }
  }
}

export function assertGemini4MaxTokens(options, requestModel, longDecode = true) {
  if (!options || options.maxTokens === undefined) return
  const routeCeiling = routeCeilingFor(requestModel, longDecode)
  if (
    !Number.isSafeInteger(options.maxTokens) ||
    options.maxTokens < 1 ||
    options.maxTokens > MAX_LONG_DECODE_TOKENS ||
    options.maxTokens > routeCeiling
  ) {
    throw new LlmError(
      `Gemini 4 maxTokens must be an integer between 1 and ${Math.min(MAX_LONG_DECODE_TOKENS, routeCeiling)}.`,
      'INVALID_REQUEST',
    )
  }
}

function parseSliceToolOutputJson(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function injectGenerateContentFileSlices(body, { sessionId, requestModel, sliceContext }) {
  if (requestModel?.api !== 'google-generative-ai' || !sliceContext?.fileSliceHub || !Array.isArray(body?.contents)) {
    return body
  }
  const entries = []
  for (let contentIdx = 0; contentIdx < body.contents.length; contentIdx++) {
    const content = body.contents[contentIdx]
    if (!Array.isArray(content?.parts)) continue
    for (let partIdx = 0; partIdx < content.parts.length; partIdx++) {
      const part = content.parts[partIdx]
      const fr = part?.functionResponse
      if (
        !fr ||
        typeof fr !== 'object' ||
        fr.name !== SLICE_TOOL_NAME ||
        fr.response?.error ||
        typeof fr.id !== 'string' ||
        !fr.id.length
      ) {
        continue
      }
      const parsed = parseSliceToolOutputJson(fr.response?.output)
      if (parsed?.ok === false) continue
      entries.push({
        key: `${contentIdx}:${partIdx}`,
        callId: fr.id,
        ...(typeof parsed?.sliceId === 'string' && parsed.sliceId.length > 0 ? { sliceId: parsed.sliceId } : {}),
        isError: false,
      })
    }
  }
  if (entries.length === 0) return body
  const allowGeminiFilesApi = typeof sliceContext.getAllowGeminiFilesApi === 'function'
    ? sliceContext.getAllowGeminiFilesApi() === true
    : sliceContext.allowGeminiFilesApi === true
  const endpointBase = typeof sliceContext.getGoogleEndpointBase === 'function'
    ? sliceContext.getGoogleEndpointBase()
    : sliceContext.endpointBase
  const resolved = sliceContext.fileSliceHub.resolveForRequest({
    sessionId,
    route: 'google-generative-ai',
    principalHash: sliceContext.principalHash,
    ...(endpointBase ? { endpointBase } : {}),
    allowGeminiFilesApi,
    protocol: 'generate-content',
    entries,
  })
  if (!(resolved instanceof Map) || resolved.size === 0) return body
  let anyContentChanged = false
  const nextContents = body.contents.map((content, contentIdx) => {
    if (!Array.isArray(content?.parts)) return content
    let contentChanged = false
    const nextParts = content.parts.map((part, partIdx) => {
      const fr = part?.functionResponse
      if (
        !fr ||
        typeof fr !== 'object' ||
        fr.name !== SLICE_TOOL_NAME ||
        fr.response?.error ||
        typeof fr.id !== 'string' ||
        !fr.id.length
      ) {
        return part
      }
      const res = resolved.get(`${contentIdx}:${partIdx}`)
      if (!res) return part
      if (res.status === 'active' && res.part) {
        contentChanged = true
        const baseResponse = fr.response && typeof fr.response === 'object' && !Array.isArray(fr.response) ? fr.response : {}
        const clonedPart = JSON.parse(JSON.stringify(res.part))
        return {
          ...part,
          functionResponse: {
            ...fr,
            parts: [...(Array.isArray(fr.parts) ? fr.parts : []), clonedPart],
            response: {
              ...baseResponse,
              slice_media: { $ref: res.displayName },
            },
          },
        }
      }
      if ((res.status === 'offloaded' || res.status === 'expired' || res.status === 'disabled') && typeof res.notice === 'string' && res.notice.length > 0) {
        contentChanged = true
        const baseResponse = fr.response && typeof fr.response === 'object' && !Array.isArray(fr.response) ? fr.response : {}
        return {
          ...part,
          functionResponse: {
            ...fr,
            response: {
              ...baseResponse,
              slice_notice: res.notice,
            },
          },
        }
      }
      return part
    })
    if (!contentChanged) return content
    anyContentChanged = true
    return { ...content, parts: nextParts }
  })
  return anyContentChanged ? { ...body, contents: nextContents } : body
}

export function gemini4StreamSimple(
  nativeStream,
  requestModel,
  context,
  options = {},
  defaultLevel = undefined,
  upstreamModelId = requestModel.id,
  longDecode = true,
  recordDiagnostic,
  servicePolicy = { tier: 'standard', headers: {} },
  captureOptions = {},
  structuredOutput,
  sliceContext,
) {
  assertPreparedStructuredOutput(structuredOutput)
  if (!isGemini4ApiClientPatched()) ensureGemini4ApiClientPatch()
  const fallback = defaultLevel ?? defaultReasoningForModel(requestModel?.id)
  const modelId = requestModel?.id
  const { level: rawLevel } = validateExplicitReasoningFields(options, modelId, fallback)
  const hasMapped = requestModel?.thinkingLevelMap && Object.prototype.hasOwnProperty.call(requestModel.thinkingLevelMap, rawLevel)
  const mapped = hasMapped ? requestModel.thinkingLevelMap[rawLevel] : rawLevel
  const level = typeof mapped === 'string' ? mapped.toLowerCase() : null
  if (!level || !levelsForModel(modelId).includes(level)) {
    throw new LlmError(
      `Model ${modelId ?? CARBON_MODEL} does not support reasoning effort "${rawLevel}".`,
      'UNSUPPORTED_REASONING_EFFORT',
    )
  }
  const { reasoning, reasoningEffort: _re, thinking, thinkingBudgets, temperature, onPayload: prior, onProviderStreamEvent: priorEvent, ...rest } = options
  assertGemini4MaxTokens(options, requestModel, longDecode)
  const routeCeiling = routeCeilingFor(requestModel, longDecode)
  const outboundCeiling = longDecode === false ? Math.min(routeCeiling, MAX_SINGLE_CALL_TOKENS) : routeCeiling
  const requestedMaxTokens = options.maxTokens === undefined ? requestModel.maxTokens : options.maxTokens
  if (requestedMaxTokens !== undefined && (!Number.isSafeInteger(requestedMaxTokens) || requestedMaxTokens < 1 || requestedMaxTokens > MAX_LONG_DECODE_TOKENS)) {
    throw new LlmError('Invalid Gemini 4 maxTokens budget.', 'INVALID_REQUEST')
  }
  const effectiveMaxTokens =
    longDecode === false && typeof requestedMaxTokens === 'number' && requestedMaxTokens > MAX_SINGLE_CALL_TOKENS
      ? MAX_SINGLE_CALL_TOKENS
      : requestedMaxTokens
  const tracker = createArgonDiagnosticTracker(
    {
      model: requestModel?.id,
      route: requestModel?.api,
      apiVersion: longDecode === false ? 'v1' : 'v1beta1',
      thinkingLevel: level.toUpperCase(),
      longDecode: longDecode !== false,
      maxTokens: effectiveMaxTokens,
      sessionId: options.sessionId,
      requestedServiceTier: servicePolicy.tier,
    },
    recordDiagnostic,
    captureOptions,
  )
  const signatures = createGoogleSignatureBridge(context, requestModel)
  const retryKey = retryKeyOf(requestModel, context, options)
  return wrapGemini4Stream(
    signatures.stream(nativeStream(requestModel, signatures.context, {
      ...rest,
      maxTokens: effectiveMaxTokens,
      async onProviderStreamEvent(chunk, model) { signatures.observe(chunk); await priorEvent?.(chunk, model) },
      async onPayload(payload, payloadModel) {
        const replacement = await prior?.(payload, payloadModel)
        let body = replacement === undefined ? payload : replacement
        if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.contents) || !body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
          throw new LlmError('Gemini 4 received an incompatible native payload.', 'INVALID_REQUEST')
        }
        if (body.model !== requestModel.id && body.model !== upstreamModelId) {
          throw new LlmError('Gemini 4 received an incompatible model payload.', 'INVALID_REQUEST')
        }
        body = signatures.restorePayload(body)
        if (structuredOutput) body = structuredOutput.generateContent(body)
        body = injectGenerateContentFileSlices(body, { sessionId: options.sessionId, requestModel, sliceContext })
        // Gemini 4 全系模型统一采用隐式缓存，官方不支持显式缓存（cachedContents），残留字段会被上游拒绝。
        delete body.cachedContent
        delete body.cached_content
        delete body.reasoningEffort
        delete body.reasoning_effort
        const {
          temperature: _t,
          topP: _tp,
          topK: _tk,
          candidateCount: _cc,
          frequencyPenalty: _fp,
          presencePenalty: _pp,
          reasoningEffort: _reBody,
          reasoning_effort: _reSnake,
          cachedContent: _ccBody,
          cached_content: _ccSnake,
          ...cleanConfig
        } = body.config
        if (Array.isArray(cleanConfig.tools)) {
          cleanConfig.tools = canonicalizeGenerateContentTools(cleanConfig.tools)
        }
        const prevHttpOptions =
          cleanConfig.httpOptions && typeof cleanConfig.httpOptions === 'object' && !Array.isArray(cleanConfig.httpOptions)
            ? cleanConfig.httpOptions
            : {}
        const sanitizedHttpOptions = { ...prevHttpOptions }
        if (Object.hasOwn(prevHttpOptions, 'extraBody') && prevHttpOptions.extraBody !== undefined) {
          sanitizedHttpOptions.extraBody = sanitizeGemini4ExtraBody(prevHttpOptions.extraBody)
        }
        assertOutboundMaxOutputTokens(body, cleanConfig, sanitizedHttpOptions.extraBody, outboundCeiling)
        const resolvedPayloadMax = cleanConfig.maxOutputTokens !== undefined
          ? cleanConfig.maxOutputTokens
          : (cleanConfig.max_output_tokens !== undefined ? cleanConfig.max_output_tokens : (effectiveMaxTokens ?? outboundCeiling))
        delete cleanConfig.max_output_tokens
        const toolMode = shouldFallbackToAutoToolMode(retryKey) ? 'AUTO' : 'VALIDATED'
        const rawExistingMode = cleanConfig.toolConfig?.functionCallingConfig?.mode
        const existingModeUpper = typeof rawExistingMode === 'string' ? rawExistingMode.trim().toUpperCase() : ''
        const preserveCallerMode =
          existingModeUpper === 'NONE' ||
          existingModeUpper === 'ANY' ||
          (existingModeUpper !== '' && existingModeUpper !== 'VALIDATED')
        const effectiveToolMode = preserveCallerMode ? rawExistingMode : toolMode
        return {
          ...body,
          model: upstreamModelId,
          config: {
            ...cleanConfig,
            maxOutputTokens: resolvedPayloadMax,
            ...(cleanConfig.tools?.some(tool => tool.functionDeclarations?.length) ? {
              toolConfig: {
                ...cleanConfig.toolConfig,
                functionCallingConfig: { ...cleanConfig.toolConfig?.functionCallingConfig, mode: effectiveToolMode },
              },
            } : {}),
            automaticContinuation: false,
            ...(requestModel.api === 'google-generative-ai' ? { store: false } : {}),
            thinkingConfig: { thinkingLevel: level.toUpperCase(), includeThoughts: true },
            httpOptions: {
              ...sanitizedHttpOptions,
              ...(Object.keys(servicePolicy.headers).length ? { headers: mergeServiceHeaders(sanitizedHttpOptions.headers, servicePolicy) } : {}),
              [ARGON_LONG_DECODE_SYMBOL]: {
                enabled: longDecode !== false,
                serviceTier: requestModel.api === 'google-generative-ai' ? servicePolicy.tier : undefined,
                store: requestModel.api === 'google-generative-ai' ? false : undefined,
                tracker,
              },
            },
          },
        }
      },
    })),
    tracker,
    options.signal,
    retryKey,
  )
}

let activePiAiPatchGeneration = null

export function installGemini4PiAiPatch(recordDiagnostic, configInput = {}, responseHub) {
  const unpatchApiClient = ensureGemini4ApiClientPatch({ lease: true })
  const proto = PiAiAdapter?.prototype
  if (!proto || typeof proto.current !== 'function') return unpatchApiClient
  const owner = { recordDiagnostic, configInput, responseHub }
  if (activePiAiPatchGeneration && activePiAiPatchGeneration.active) {
    const existing = activePiAiPatchGeneration
    existing.owners.push(owner)
    return () => existing.removeOwner(owner, unpatchApiClient)
  }
  const origCurrent = proto.current
  const origPrepareCall = typeof proto.prepareCall === 'function' ? proto.prepareCall : null
  const origProtoStream = typeof proto.stream === 'function' ? proto.stream : null
  const patchedProviders = new Map()
  const patchedModels = new Map()
  const owners = [owner]
  const currentOwner = () => owners.at(-1)
  const ensureGemini4Capabilities = piProvider => {
    if (typeof piProvider?.getModels !== 'function') return
    try {
      for (const m of piProvider.getModels()) {
        if (isGemini4Model(m)) {
          try {
            if (!patchedModels.has(m)) {
              patchedModels.set(m, {
                hadReasoning: Object.prototype.hasOwnProperty.call(m, 'reasoning'),
                reasoning: m.reasoning,
                hadMap: Object.prototype.hasOwnProperty.call(m, 'thinkingLevelMap'),
                thinkingLevelMap: m.thinkingLevelMap,
              })
            }
            m.reasoning = true
            m.thinkingLevelMap = { ...thinkingLevelMapFor(m.id) }
          } catch {}
        }
      }
    } catch {}
  }
  const mapStreamThinkingOption = options => {
    if (!options || typeof options !== 'object' || Array.isArray(options)) return options
    if (options.reasoning !== undefined || options.reasoningEffort !== undefined) return options
    const thinking = options.thinking
    if (!thinking || typeof thinking !== 'object' || Array.isArray(thinking)) return options
    if (thinking.enabled === false || (typeof thinking.budgetTokens === 'number' && thinking.budgetTokens <= 0)) {
      return { ...options, reasoning: 'off' }
    }
    if (typeof thinking.level === 'string') return { ...options, reasoning: thinking.level }
    return options
  }
  const canAssignProviderProp = (obj, prop) => {
    try {
      if (Object.isFrozen(obj)) return false
      let cur = obj
      while (cur !== null && cur !== undefined) {
        const desc = Object.getOwnPropertyDescriptor(cur, prop)
        if (desc) {
          if (desc.writable === false) return false
          if (!('writable' in desc) && typeof desc.set !== 'function') return false
          if (cur !== obj && !Object.isExtensible(obj)) return false
          return true
        }
        cur = Object.getPrototypeOf(cur)
      }
      return Object.isExtensible(obj)
    } catch {
      return false
    }
  }
  const wrapProvider = (piProvider, defaultReasoning) => {
    if (!piProvider || typeof piProvider.streamSimple !== 'function' || typeof piProvider.stream !== 'function') return
    ensureGemini4Capabilities(piProvider)
    if (piProvider.id === PROVIDER || patchedProviders.has(piProvider)) return
    if (!canAssignProviderProp(piProvider, 'stream') || !canAssignProviderProp(piProvider, 'streamSimple')) return
    const origStream = piProvider.stream
    const origStreamSimple = piProvider.streamSimple
    const hadOwnStream = Object.prototype.hasOwnProperty.call(piProvider, 'stream')
    const hadOwnStreamSimple = Object.prototype.hasOwnProperty.call(piProvider, 'streamSimple')
    const dispatchGemini4 = (requestModel, context, options = {}) => {
      const activeOwner = currentOwner()
      const cfg = resolveConfigValues(activeOwner?.configInput)
      const upstreamId = resolveOfficialGemini4Model(requestModel?.id)?.upstreamModel ?? requestModel.id
      return gemini4StreamSimple(
        (m, c, o) => origStream.call(piProvider, m, c, o), requestModel, context, options,
        defaultReasoning, upstreamId, cfg.longDecode, activeOwner?.recordDiagnostic,
        resolveServicePolicy(cfg, requestModel.api, 'generate-content'),
        { responseHub: activeOwner?.responseHub, retainRawResponses: cfg.retainRawResponses },
      )
    }
    function patchedStreamSimple(requestModel, context, options = {}) {
      if (gen.active && isGemini4Model(requestModel)) return dispatchGemini4(requestModel, context, options)
      return origStreamSimple.call(this, requestModel, context, options)
    }
    function patchedStream(requestModel, context, options = {}) {
      if (gen.active && isGemini4Model(requestModel)) return dispatchGemini4(requestModel, context, mapStreamThinkingOption(options))
      return origStream.call(this, requestModel, context, options)
    }
    let streamAssigned = false
    try {
      piProvider.stream = patchedStream
      streamAssigned = true
      piProvider.streamSimple = patchedStreamSimple
    } catch {
      if (streamAssigned) {
        try {
          if (!hadOwnStream && Object.prototype.hasOwnProperty.call(piProvider, 'stream')) delete piProvider.stream
          else piProvider.stream = origStream
        } catch {}
      }
      return
    }
    patchedProviders.set(piProvider, { origStream, patchedStream, origStreamSimple, patchedStreamSimple, hadOwnStream, hadOwnStreamSimple })
  }
  const isNativeGemini4Target = (instance, provider, model) =>
    gen.active &&
    !(instance instanceof ArgonAdapter) &&
    (provider === 'google' || provider === NATIVE_PROVIDER) &&
    typeof model === 'string' &&
    /^(?:models\/)?gemini-4\b/i.test(model)
  function patchedCurrent() {
    const snapshot = origCurrent.call(this)
    if (gen.active && snapshot?.profiles instanceof Map) {
      for (const profile of snapshot.profiles.values()) {
        if (profile?.piProvider) wrapProvider(profile.piProvider, profile.reasoning)
      }
    }
    return snapshot
  }
  async function patchedPrepareCall(provider, model, signal) {
    const prepared = await origPrepareCall.call(this, provider, model, signal)
    if (!isNativeGemini4Target(this, provider, model)) return prepared
    const origPreparedStream = prepared.stream
    const resolvedModel = this.current?.()?.models?.getModel?.(provider, model)
    return {
      ...prepared,
      stream: options => {
        if (!gen.active) return origPreparedStream(options)
        const pinned = preparePinnedStreamOptions(options, provider, model)
        if (resolvedModel) assertGemini4MaxTokens(pinned, resolvedModel, resolveConfigValues(currentOwner()?.configInput).longDecode)
        return origPreparedStream(generateContentHistory(pinned, model))
      },
    }
  }
  async function* patchedProtoStream(options) {
    if (options && typeof options === 'object' && !Array.isArray(options) && isNativeGemini4Target(this, options.provider, options.model)) {
      const resolvedModel = this.current?.()?.models?.getModel?.(options.provider, options.model)
      const pinned = preparePinnedStreamOptions(options, options.provider, options.model)
      if (resolvedModel) assertGemini4MaxTokens(pinned, resolvedModel, resolveConfigValues(currentOwner()?.configInput).longDecode)
      const normalized = generateContentHistory(pinned, options.model)
      yield* origProtoStream.call(this, normalized)
      return
    }
    yield* origProtoStream.call(this, options)
  }
  const gen = {
    active: true,
    owners,
    removeOwner(targetOwner, ownerApiUnpatch) {
      const idx = owners.indexOf(targetOwner)
      if (idx === -1) return
      owners.splice(idx, 1)
      ownerApiUnpatch()
      if (owners.length > 0 || !gen.active) return
      gen.active = false
      if (activePiAiPatchGeneration === gen) activePiAiPatchGeneration = null
      if (proto.current === patchedCurrent) proto.current = origCurrent
      if (origPrepareCall && proto.prepareCall === patchedPrepareCall) proto.prepareCall = origPrepareCall
      if (origProtoStream && proto.stream === patchedProtoStream) proto.stream = origProtoStream
      for (const [piProvider, { origStream, patchedStream, origStreamSimple, patchedStreamSimple, hadOwnStream, hadOwnStreamSimple }] of patchedProviders) {
        try {
          if (piProvider.stream === patchedStream) {
            if (!hadOwnStream && Object.prototype.hasOwnProperty.call(piProvider, 'stream')) delete piProvider.stream
            else piProvider.stream = origStream
          }
        } catch {}
        try {
          if (piProvider.streamSimple === patchedStreamSimple) {
            if (!hadOwnStreamSimple && Object.prototype.hasOwnProperty.call(piProvider, 'streamSimple')) delete piProvider.streamSimple
            else piProvider.streamSimple = origStreamSimple
          }
        } catch {}
      }
      patchedProviders.clear()
      for (const [m, saved] of patchedModels) {
        try {
          if (saved.hadReasoning) m.reasoning = saved.reasoning
          else delete m.reasoning
          if (saved.hadMap) m.thinkingLevelMap = saved.thinkingLevelMap
          else delete m.thinkingLevelMap
        } catch {}
      }
      patchedModels.clear()
    },
  }
  activePiAiPatchGeneration = gen
  proto.current = patchedCurrent
  if (origPrepareCall) proto.prepareCall = patchedPrepareCall
  if (origProtoStream) proto.stream = patchedProtoStream
  return () => gen.removeOwner(owner, unpatchApiClient)
}

export function resolveConfigValues(raw = {}) {
  const source = typeof raw === 'function' ? raw() : raw
  const showInModelPicker = readVal(source?.showInModelPicker) ?? true
  const rawReasoning = readVal(source?.reasoning)
  const hasExplicitReasoning = rawReasoning !== undefined
  const reasoning = rawReasoning ?? 'medium'
  const longDecode = readVal(source?.longDecode) ?? true
  const contextWindow = readVal(source?.contextWindow) ?? 1048576
  const rawMaxTokens = readVal(source?.maxTokens) ?? MAX_SINGLE_CALL_TOKENS
  const googleProtocol = readVal(source?.googleProtocol) ?? 'generate-content'
  const vertexProtocol = readVal(source?.vertexProtocol) ?? 'generate-content'
  const googleServiceTier = readVal(source?.googleServiceTier) ?? 'standard'
  const vertexServiceTier = readVal(source?.vertexServiceTier) ?? 'standard'
  const vertexPaygoOnly = readVal(source?.vertexPaygoOnly) ?? false
  const retainRawResponses = readVal(source?.retainRawResponses) ?? false
  if (typeof retainRawResponses !== 'boolean') throw new LlmError('Raw response retention consent must be an explicit boolean.', 'INVALID_CONFIG')
  const allowGeminiFilesApi = readVal(source?.allowGeminiFilesApi) ?? false
  if (typeof allowGeminiFilesApi !== 'boolean') throw new LlmError('Gemini Files API upload consent must be an explicit boolean.', 'INVALID_CONFIG')
  if (![googleServiceTier, vertexServiceTier].every(tier => SERVICE_TIERS.includes(tier))) throw new LlmError('Invalid Argon service tier.', 'INVALID_CONFIG')
  if (typeof vertexPaygoOnly !== 'boolean') throw new LlmError('Vertex PayGo-only selection must be a boolean.', 'INVALID_CONFIG')
  const interactionsBackground = readVal(source?.interactionsBackground) ?? false
  const allowInteractionStorage = readVal(source?.allowInteractionStorage) ?? false
  if (typeof interactionsBackground !== 'boolean' || typeof allowInteractionStorage !== 'boolean') throw new LlmError('Interactions background/storage consent must be explicit booleans.', 'INVALID_CONFIG')
  const rawToolRetrieval = readVal(source?.interactionsToolRetrieval)
  const interactionsToolRetrieval = rawToolRetrieval === undefined ? DEFAULT_TOOL_RETRIEVAL_MODE : rawToolRetrieval
  if (!TOOL_RETRIEVAL_MODES.includes(interactionsToolRetrieval)) throw new LlmError('Invalid Argon interactions tool retrieval mode.', 'INVALID_CONFIG')
  for (const protocol of [googleProtocol, vertexProtocol]) {
    if (!['generate-content', 'interactions'].includes(protocol)) throw new LlmError('Invalid Argon protocol.', 'INVALID_CONFIG')
  }
  if (!LEVELS.includes(reasoning)) throw new LlmError('Invalid default Argon effort.', 'INVALID_CONFIG')
  for (const [key, val] of [['contextWindow', contextWindow], ['maxTokens', rawMaxTokens]]) {
    if (!Number.isSafeInteger(val) || val <= 0 || val > MAX_LONG_DECODE_TOKENS) throw new LlmError('Invalid Argon ' + key, 'INVALID_CONFIG')
  }
  const hasExplicitMaxTokens = source?.maxTokens !== undefined && readVal(source?.maxTokens) !== undefined
  const enabledLongDecode = Boolean(longDecode)
  const capByMode = enabledLongDecode ? Math.min(rawMaxTokens, MAX_LONG_DECODE_TOKENS) : Math.min(rawMaxTokens, MAX_SINGLE_CALL_TOKENS)
  const safeCompactionCap = contextWindow > COMPACTION_HEADROOM_FLOOR ? contextWindow - COMPACTION_HEADROOM_FLOOR : contextWindow
  const maxTokens = Math.max(1, Math.min(capByMode, safeCompactionCap))
  const explicitMaxTokensCap = hasExplicitMaxTokens
    ? Math.max(1, Math.min(rawMaxTokens, contextWindow, MAX_LONG_DECODE_TOKENS))
    : Math.max(1, Math.min(MAX_LONG_DECODE_TOKENS, contextWindow))
  return {
    showInModelPicker: Boolean(showInModelPicker),
    reasoning,
    hasExplicitReasoning,
    longDecode: enabledLongDecode,
    contextWindow,
    maxTokens,
    hasExplicitMaxTokens,
    explicitMaxTokensCap,
    googleProtocol,
    vertexProtocol,
    googleServiceTier,
    vertexServiceTier,
    vertexPaygoOnly,
    retainRawResponses,
    allowGeminiFilesApi,
    interactionsBackground,
    allowInteractionStorage,
    interactionsToolRetrieval,
    routes: source?.routes,
  }
}

export function deepFreezeClone(value, seen = new WeakMap()) {
  if (!value || typeof value !== 'object') return value
  if (seen.has(value)) return seen.get(value)
  const proto = Object.getPrototypeOf(value)
  const copy = Array.isArray(value)
    ? (proto === Array.prototype ? new Array(value.length) : Object.setPrototypeOf(new Array(value.length), proto))
    : Object.create(proto)
  seen.set(value, copy)
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (!desc) continue
    Object.defineProperty(copy, key, 'value' in desc
      ? { ...desc, value: deepFreezeClone(desc.value, seen) }
      : desc)
  }
  return Object.freeze(copy)
}

function freezeDescriptor(descriptor) {
  return deepFreezeClone(descriptor)
}

/** Serve the official Vertex AI and Gemini API models in one plugin group. */
export function argonProvider(nativeVertex, models, defaultLevel = undefined, nativeGoogle = googleProvider(), longDecode = true, recordDiagnostic, serviceConfig = {}, responseHub, structuredOutput, fileSliceHub, slicePolicy) {
  const frozenModels = (Array.isArray(models) ? models : [models]).map(freezeDescriptor)
  const modelMap = new Map(frozenModels.map(m => [m.id, m]))
  return {
    id: PROVIDER,
    name: 'Gemini 4 Adapter',
    auth: nativeVertex.auth,
    getModels: () => [...frozenModels],
    streamSimple(requestModel, context, options = {}) {
      const configured = modelMap.get(requestModel?.id)
      if (!configured || requestModel?.provider !== PROVIDER) {
        throw new LlmError('Gemini 4 Adapter only serves configured Gemini 4 routes.', 'UNSUPPORTED_OPTION')
      }
      if (requestModel.api !== undefined && requestModel.api !== configured.api) {
        throw new LlmError('Gemini 4 Adapter only serves google-vertex or google-generative-ai.', 'UNSUPPORTED_OPTION')
      }
      const effectiveModel = {
        ...configured,
        ...requestModel,
        id: configured.id,
        provider: PROVIDER,
        api: configured.api,
        baseUrl: configured.baseUrl,
        contextWindow: configured.contextWindow,
        maxTokens: configured.maxTokens,
        thinkingLevelMap: configured.thinkingLevelMap,
        [MAX_TOKENS_CEILING]: configured[MAX_TOKENS_CEILING] ?? (Number.isSafeInteger(configured.maxTokens) ? configured.maxTokens : undefined),
      }
      const requestedMaxTokens = options.maxTokens === undefined ? configured.maxTokens : options.maxTokens
      const { env: rawEnv, apiKey: vertexApiKey, ...restOptions } = options
      const cleanEnv = rawEnv ? { ...rawEnv } : undefined
      if (cleanEnv) {
        delete cleanEnv.__GOOGLE_API_KEY__
      }
      if (configured.api === 'google-generative-ai') {
        const apiKey = rawEnv?.__GOOGLE_API_KEY__
        if (!apiKey) throw new LlmError('Gemini API credentials are not configured.', 'MISSING_CREDENTIAL')
        const policy = resolveServicePolicy(serviceConfig, 'google-generative-ai', 'generate-content')
        const sliceContext = fileSliceHub
          ? {
              fileSliceHub,
              allowGeminiFilesApi: serviceConfig.allowGeminiFilesApi === true,
              ...(typeof slicePolicy?.getAllowGeminiFilesApi === 'function' ? { getAllowGeminiFilesApi: slicePolicy.getAllowGeminiFilesApi } : {}),
              getGoogleEndpointBase: () => filesBaseEndpoint({ baseURL: configured.baseUrl }),
              principalHash: geminiApiPrincipalHash(apiKey),
            }
          : undefined
        return gemini4StreamSimple(
          (m, c, o) => nativeGoogle.stream(m, c, o),
          effectiveModel,
          context,
          { ...restOptions, ...(cleanEnv ? { env: cleanEnv } : {}), ...(apiKey ? { apiKey } : {}), maxTokens: requestedMaxTokens },
          defaultLevel,
          officialUpstreamModel(configured.id),
          longDecode,
          recordDiagnostic,
          policy,
          { responseHub, retainRawResponses: serviceConfig.retainRawResponses }, structuredOutput, sliceContext,
        )
      }
      if (effectiveModel.api !== 'google-vertex') {
        throw new LlmError('Gemini 4 Adapter only serves google-vertex or google-generative-ai.', 'UNSUPPORTED_OPTION')
      }
      return gemini4StreamSimple(
        (m, c, o) => nativeVertex.stream(m, c, o),
        effectiveModel,
        context,
        { ...restOptions, ...(cleanEnv ? { env: cleanEnv } : {}), ...(vertexApiKey ? { apiKey: vertexApiKey } : {}), maxTokens: requestedMaxTokens },
        defaultLevel,
        officialUpstreamModel(configured.id),
        longDecode,
        recordDiagnostic,
        resolveServicePolicy(serviceConfig, 'google-vertex', 'generate-content'),
        { responseHub, retainRawResponses: serviceConfig.retainRawResponses }, structuredOutput,
      )
    },
  }
}

function interactionsApiVersionForRoute(route, routes) {
  if (route !== 'google-generative-ai') return 'v1beta1'
  const baseURL = routes?.googleBaseUrl
  if (!baseURL) return 'v1beta'
  try {
    return inferInteractionsApiVersion(interactionsEndpoint({ route, baseURL }), route)
  } catch {
    return inferInteractionsApiVersion(baseURL, route)
  }
}

export class ArgonAdapter extends LlmAdapter {
  constructor(inner, isVisible = () => true, interactionHandler, configSnapshot) {
    super()
    this.inner = inner
    this.isVisible = isVisible
    this.interactionHandler = interactionHandler
    this.configSnapshot = configSnapshot
  }
  providerInfo(provider) { return this.inner.providerInfo(provider) }
  providerRetryPolicy(provider) { return this.inner.providerRetryPolicy(provider) }
  imageRequestPricing(provider, model) {
    return this.inner.imageRequestPricing?.(provider, mapLegacyArgonAlias(provider, model))
  }
  imageRequestTarget(provider, model, image) {
    const targetModel = mapLegacyArgonAlias(provider, model)
    const cfg = this.configSnapshot?.()
    const protocol = isGoogleApiModel(targetModel) ? cfg?.googleProtocol : cfg?.vertexProtocol
    if (provider === PROVIDER && protocol === 'interactions' && this.interactionHandler) return interactionImageRequestTarget(image)
    return this.inner.imageRequestTarget(provider, targetModel, image)
  }
  async listModels(provider) {
    if (!this.isVisible()) return []
    return this.inner.listModels(provider)
  }
  async resolveModel(provider, model, signal) {
    const targetModel = mapLegacyArgonAlias(provider, model)
    const resolved = await this.inner.resolveModel(provider, targetModel, signal)
    const cfg = this.configSnapshot?.()
    const route = isGoogleApiModel(targetModel) ? 'google-generative-ai' : 'google-vertex'
    const protocol = route === 'google-generative-ai' ? cfg?.googleProtocol : cfg?.vertexProtocol
    const apiVersion = interactionsApiVersionForRoute(route, cfg?.routes)
    const base = targetModel !== model ? { ...resolved, id: model } : resolved
    if (provider === PROVIDER && supportsInteractionsMidConvoUpdate({ model: targetModel, route, protocol, apiVersion })) {
      return { ...base, systemPromptUpdate: 'in-history', toolUpdate: 'in-history' }
    }
    return base
  }
  async prepareCall(provider, model, signal) {
    const cfg = this.configSnapshot?.()
    const targetModel = mapLegacyArgonAlias(provider, model)
    const googleApi = isGoogleApiModel(targetModel)
    const route = googleApi ? 'google-generative-ai' : 'google-vertex'
    const protocol = googleApi ? cfg?.googleProtocol : cfg?.vertexProtocol
    if (provider === PROVIDER && cfg) resolveServicePolicy(cfg, route, protocol)
    const prepared = await this.inner.prepareCall(provider, targetModel, signal)
    const basePreparedModel = targetModel !== model ? { ...prepared.model, id: model } : prepared.model
    const resolvedModel = provider === PROVIDER
      ? (this.inner.current?.()?.models?.getModel?.(provider, targetModel) ?? (cfg ? { provider, id: targetModel, [MAX_TOKENS_CEILING]: cfg.explicitMaxTokensCap } : undefined))
      : undefined
    if (provider === PROVIDER && protocol === 'interactions' && this.interactionHandler) {
      const apiVersion = interactionsApiVersionForRoute(route, cfg?.routes)
      const midConvoSupported = supportsInteractionsMidConvoUpdate({ model: targetModel, route, protocol, apiVersion })
      const preparedModel = midConvoSupported
        ? { ...basePreparedModel, systemPromptUpdate: 'in-history', toolUpdate: 'in-history' }
        : basePreparedModel
      return {
        model: preparedModel,
        stream: options => {
          const pinned = pinPreparedOptions(options, provider, model, targetModel)
          assertGemini4MaxTokens(pinned, resolvedModel, cfg?.longDecode)
          const defaultReasoning = cfg?.hasExplicitReasoning === false ? defaultReasoningForModel(targetModel) : (cfg?.reasoning ?? defaultReasoningForModel(targetModel))
          const check = resolveGemini4ReasoningLevel(pinned, targetModel, defaultReasoning)
          if (!check.ok) {
            const message = check.errorType === 'conflict'
              ? 'Conflicting reasoning and reasoningEffort options in Interactions request.'
              : (check.supportsXhigh ? 'Gemini 4 (Hydrogen / Neon) requires low, medium, high, or xhigh thinking.' : 'Gemini 4 Carbon requires low, medium, or high thinking.')
            const code = check.errorType === 'conflict' ? 'INVALID_REQUEST' : 'UNSUPPORTED_REASONING_EFFORT'
            return (async function* () {
              yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
            })()
          }
          return this.interactionHandler(syncGemini4ReasoningOptions(pinned, targetModel), cfg)
        },
      }
    }
    return {
      ...prepared,
      model: basePreparedModel,
      stream: options => {
        const pinned = preparePinnedStreamOptions(options, provider, model, targetModel)
        if (provider === PROVIDER) assertGemini4MaxTokens(pinned, resolvedModel, cfg?.longDecode)
        return prepared.stream(generateContentHistory(pinned, targetModel))
      },
    }
  }
  async *stream(options) {
    assertPlainRequestOptions(options)
    const prepared = await this.prepareCall(options.provider, options.model, options.signal)
    yield* prepared.stream(options)
  }
}

export function createConfiguredInteractionQuery(ctx, configInput) {
  const environment = launchEnvironmentOf(ctx)
  return createInteractionQuery({
    GoogleGenAI,
    getRoutes: () => {
      const source = typeof configInput === 'function' ? configInput() : configInput
      return detectPiAiArgonRoutes(ctx, readVal(source?.routes))
    },
    // Same credential precedence as generation, but a store failure must not
    // silently select a different ambient account for an arbitrary-ID lookup.
    resolveSecret: async name => (await ctx?.get?.('credentials')?.resolve?.(name))?.value || environment.get(name)?.value,
  })
}

// Optional constructor-owned format is for an explicit auxiliary result request;
// it is not a user default or a hidden extension of Host GenerateOptions.
export function createArgonAdapter(ctx, configInput, nativeVertex = googleVertexProvider(), nativeGoogle = googleProvider(), recordDiagnostic, taskHub, responseHub, structuredOutput, fileSliceHub) {
  assertPreparedStructuredOutput(structuredOutput)
  resolveConfigValues(configInput)
  const environment = launchEnvironmentOf(ctx)
  const resolveSecret = async name => {
    // A failed credential store must never silently select an ambient account.
    const cred = await ctx?.get?.('credentials')?.resolve?.(name)
    if (cred?.value) return cred.value
    return environment.get(name)?.value
  }
  const authContext = {
    env: async key => resolveSecret(key),
    async fileExists(file) {
      const expanded = file.startsWith('~/') || file === '~' ? resolve(homedir(), file === '~' ? '' : file.slice(2)) : file
      try { await access(expanded); return true } catch { return false }
    },
  }
  let cachedKey = ''
  let cachedProfiles = null
  const getProfiles = () => {
    const cfg = resolveConfigValues(configInput)
    const detected = detectPiAiArgonRoutes(ctx, cfg.routes)
    const key = JSON.stringify({
      r: cfg.reasoning,
      explicitR: cfg.hasExplicitReasoning,
      ld: cfg.longDecode,
      cw: cfg.contextWindow,
      mt: cfg.maxTokens,
      explicitMt: cfg.hasExplicitMaxTokens,
      capMt: cfg.explicitMaxTokensCap,
      visible: cfg.showInModelPicker,
      gp: cfg.googleProtocol,
      vp: cfg.vertexProtocol,
      background: cfg.interactionsBackground,
      storage: cfg.allowInteractionStorage,
      tr: cfg.interactionsToolRetrieval,
      gt: cfg.googleServiceTier,
      vt: cfg.vertexServiceTier,
      paygo: cfg.vertexPaygoOnly,
      raw: cfg.retainRawResponses,
      filesApi: cfg.allowGeminiFilesApi,
      v: detected.hasVertex,
      g: detected.hasGoogle,
      vc: detected.hasVertexCarbon,
      gc: detected.hasGoogleCarbon,
      vh: detected.hasVertexHydrogen,
      gh: detected.hasGoogleHydrogen,
      vn: detected.hasVertexNeon,
      gn: detected.hasGoogleNeon,
      ge: detected.googleApiKeyEnv,
      gb: detected.googleBaseUrl,
      gav: interactionsApiVersionForRoute('google-generative-ai', detected),
      vb: detected.vertexBaseUrl,
    })
    if (key === cachedKey && cachedProfiles) return cachedProfiles
    const auth = {
      apiKey: {
        ...nativeVertex.auth.apiKey,
        async resolve(input) {
          const vertexRes = await nativeVertex.auth.apiKey.resolve(input)
          const env = {}
          for (const k of ENV_KEYS) {
            const val = await input.ctx.env(k)
            if (val !== undefined) env[k] = val
          }
          const googleKey =
            (await input.ctx.env(detected.googleApiKeyEnv || 'GOOGLE_API_KEY')) ??
            (await input.ctx.env('GOOGLE_API_KEY')) ??
            (await input.ctx.env('GEMINI_API_KEY'))
          if (googleKey) env.__GOOGLE_API_KEY__ = googleKey
          if (vertexRes) {
            return { ...vertexRes, env: { ...env, ...vertexRes.env } }
          }
          if (googleKey) {
            return { auth: {}, env, source: detected.googleApiKeyEnv || 'GOOGLE_API_KEY' }
          }
          return undefined
        },
      },
    }
    const models = []
    if (detected.hasVertexCarbon) {
      models.push({
        id: CARBON_MODEL,
        name: detected.hasGoogle ? 'Gemini 4 Carbon (Vertex AI)' : 'Gemini 4 Carbon',
        provider: PROVIDER,
        api: 'google-vertex',
        baseUrl: detected.vertexBaseUrl || 'https://{location}-aiplatform.googleapis.com',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: cfg.contextWindow,
        maxTokens: cfg.maxTokens,
        thinkingLevelMap: { ...DEFAULT_THINKING_MAP },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })
    }
    if (detected.hasVertexHydrogen) {
      models.push({
        id: HYDROGEN_MODEL,
        name: detected.hasGoogle ? 'Gemini 4 Hydrogen (Vertex AI)' : 'Gemini 4 Hydrogen',
        provider: PROVIDER,
        api: 'google-vertex',
        baseUrl: detected.vertexBaseUrl || 'https://{location}-aiplatform.googleapis.com',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: cfg.contextWindow,
        maxTokens: cfg.maxTokens,
        thinkingLevelMap: { ...HYDROGEN_THINKING_MAP },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })
    }
    if (detected.hasVertexNeon) {
      models.push({
        id: NEON_MODEL,
        name: detected.hasGoogle ? 'Gemini 4 Neon (Vertex AI)' : 'Gemini 4 Neon',
        provider: PROVIDER,
        api: 'google-vertex',
        baseUrl: detected.vertexBaseUrl || 'https://{location}-aiplatform.googleapis.com',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: cfg.contextWindow,
        maxTokens: cfg.maxTokens,
        thinkingLevelMap: { ...HYDROGEN_THINKING_MAP },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })
    }
    if (detected.hasGoogleCarbon) {
      models.push({
        id: GOOGLE_API_CARBON_MODEL,
        name: 'Gemini 4 Carbon (Gemini API)',
        provider: PROVIDER,
        api: 'google-generative-ai',
        baseUrl: detected.googleBaseUrl || 'https://generativelanguage.googleapis.com/v1beta',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: cfg.contextWindow,
        maxTokens: cfg.maxTokens,
        thinkingLevelMap: { ...DEFAULT_THINKING_MAP },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })
    }
    if (detected.hasGoogleHydrogen) {
      models.push({
        id: GOOGLE_API_HYDROGEN_MODEL,
        name: 'Gemini 4 Hydrogen (Gemini API)',
        provider: PROVIDER,
        api: 'google-generative-ai',
        baseUrl: detected.googleBaseUrl || 'https://generativelanguage.googleapis.com/v1beta',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: cfg.contextWindow,
        maxTokens: cfg.maxTokens,
        thinkingLevelMap: { ...HYDROGEN_THINKING_MAP },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })
    }
    if (detected.hasGoogleNeon) {
      models.push({
        id: GOOGLE_API_NEON_MODEL,
        name: 'Gemini 4 Neon (Gemini API)',
        provider: PROVIDER,
        api: 'google-generative-ai',
        baseUrl: detected.googleBaseUrl || 'https://generativelanguage.googleapis.com/v1beta',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: cfg.contextWindow,
        maxTokens: cfg.maxTokens,
        thinkingLevelMap: { ...HYDROGEN_THINKING_MAP },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })
    }
    for (let i = 0; i < models.length; i++) {
      const mProtocol = models[i].api === 'google-generative-ai' ? cfg.googleProtocol : cfg.vertexProtocol
      const mApiVersion = interactionsApiVersionForRoute(models[i].api, detected)
      if (supportsInteractionsMidConvoUpdate({ model: models[i].id, route: models[i].api, protocol: mProtocol, apiVersion: mApiVersion })) {
        models[i].systemPromptUpdate = 'in-history'
        models[i].toolUpdate = 'in-history'
      }
      models[i][MAX_TOKENS_CEILING] = cfg.explicitMaxTokensCap
      models[i] = freezeDescriptor(models[i])
    }
    const configuredMaxTokens = new Map(models.map(m => [m.id, cfg.maxTokens]))
    const configuredReasoning = cfg.hasExplicitReasoning ? cfg.reasoning : undefined
    const slicePolicy = fileSliceHub
      ? {
          getAllowGeminiFilesApi: () => resolveConfigValues(configInput).allowGeminiFilesApi === true,
        }
      : undefined
    const provider = argonProvider({ ...nativeVertex, auth }, models, configuredReasoning, nativeGoogle, cfg.longDecode, recordDiagnostic, cfg, responseHub, structuredOutput, fileSliceHub, slicePolicy)
    cachedKey = key
    cachedProfiles = new Map([[PROVIDER, {
      provider: PROVIDER,
      displayName: 'Gemini 4 Adapter',
      piProvider: provider,
      reasoning: configuredReasoning,
      streamIdleTimeoutMs: cfg.longDecode ? STREAM_READ_TIMEOUT_MS + 60000 : STREAM_READ_TIMEOUT_MS,
      maxRequestImageBytes: 20 * 1024 * 1024,
      requestImagePixelBudget: 2048 * 2048,
      // This is a resolved PiAiAdapter profile, not a provider config passed to resolveProfiles.
      requestImageBudgetCount: 20,
      maxImageBytes: 1024 * 1024,
      requestImageMaxBytes: 1024 * 1024, // Pre-RC1 profile field.
      maxRequestImages: 50,
      imageOffloadCountQuantum: 10,
      retryPolicy: resolveRetryPolicy(undefined, 'local-vertex-argon'),
      modelErrors: new Map(),
      configuredMaxTokens,
    }]])
    return cachedProfiles
  }
  const inner = new PiAiAdapter({
    profiles: getProfiles,
    resolveApiKey: async () => undefined,
    auth: { authContext },
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, path => ctx.get('fs')?.processPathFromHostPath(path), ref),
  })
  const configSnapshot = () => {
    const cfg = resolveConfigValues(configInput)
    return { ...cfg, routes: detectPiAiArgonRoutes(ctx, cfg.routes) }
  }
  const interactionHandler = createInteractionsHandler({ ctx, GoogleGenAI, resolveSecret, getRoutes: cfg => cfg.routes, taskHub, recordDiagnostic, responseHub, structuredOutput, fileSliceHub, getLiveConfig: configSnapshot })
  return new ArgonAdapter(inner, () => configSnapshot().showInModelPicker, interactionHandler, configSnapshot)
}
