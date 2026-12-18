import { createHash } from 'node:crypto'
import { SLICE_TOOL_NAME } from './file-slicing.js'
export const INTERACTIONS_REPLAY_API = 'google-interactions-v1'
export const TOOL_RETRIEVAL_MODES = Object.freeze(['off', 'explicit', 'auto'])
export const DEFAULT_TOOL_RETRIEVAL_MODE = 'explicit'
export const CORE_RESIDENT_TOOLS = Object.freeze([
  'bash', 'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'ls',
  'view_image', 'todo_write', 'ask_user', 'subagent', 'task', 'skill',
  'run_code', 'web_search', 'web_fetch',
])
const CORE_RESIDENT_TOOL_SET = new Set(CORE_RESIDENT_TOOLS)
const TOOL_RETRIEVAL_FAMILIES = new Set(['argon', 'carbon', 'hydrogen', 'neon', 'helium'])
const ALLOWED_TOOL_CHOICES = new Set(['auto', 'any', 'none', 'validated'])
const ALLOWED_REPLAY_STEP_TYPES = new Set([
  'thought', 'model_output', 'function_call',
  'tool_search_call', 'tool_search_result',
  'processing_call', 'processing_result',
])
const MEDIA_CONTENT_TYPES = new Set(['image', 'audio', 'document', 'video'])

export const OFFICIAL_GEMINI4_MODEL_RE = /^(?:models\/)?(gemini-(?:4-(argon|carbon|hydrogen|neon)|helium))(-google)?$/i
export const DEFAULT_OFFICIAL_MODEL = 'gemini-4-carbon'
export function resolveOfficialGemini4Model(modelId) {
  if (typeof modelId !== 'string') return null
  const match = OFFICIAL_GEMINI4_MODEL_RE.exec(modelId)
  if (!match) return null
  const requestedModel = match[1].toLowerCase()
  const family = match[2]?.toLowerCase() ?? 'helium'
  const isGoogleApi = Boolean(match[3])
  const deprecated = family === 'argon'
  const upstreamModel = deprecated ? DEFAULT_OFFICIAL_MODEL : requestedModel
  return {
    canonicalId: `${requestedModel}${isGoogleApi ? '-google' : ''}`,
    upstreamModel,
    family,
    isGoogleApi,
    supportsXhigh: family === 'hydrogen' || family === 'neon' || family === 'helium',
    deprecated,
  }
}
/** Gemini API 官方直连模型判定（活跃 Carbon、Hydrogen、Neon、Helium 及已弃用 Argon 兼容路由，支持可选 models/ 前缀）。 */
export function isGoogleApiModel(modelId) {
  return resolveOfficialGemini4Model(modelId)?.isGoogleApi ?? false
}
/** 官方直连（Vertex AI / Gemini API）对应的上游模型 ID；空值及已弃用 Argon 均路由至 Carbon，未知非空模型报错。 */
export function officialUpstreamModel(modelId, { createError } = {}) {
  if (modelId === undefined || modelId === null || modelId === '') return DEFAULT_OFFICIAL_MODEL
  const resolved = resolveOfficialGemini4Model(modelId)
  if (!resolved) {
    const message = `Unknown Gemini 4 official model: ${String(modelId)}`
    if (typeof createError === 'function') throw createError(message, 'UNKNOWN_MODEL')
    throw Object.assign(new Error(message), { code: 'UNKNOWN_MODEL' })
  }
  return resolved.upstreamModel
}

export function supportsInteractionsMidConvoUpdate({ model, route, protocol, apiVersion } = {}) {
  if (protocol !== 'interactions') return false
  if (route !== 'google-generative-ai') return false
  if (typeof apiVersion === 'string' && apiVersion.toLowerCase() === 'v1') return false
  const official = resolveOfficialGemini4Model(model)
  return Boolean(official && TOOL_RETRIEVAL_FAMILIES.has(official.family))
}
export function supportsInteractionsToolRetrieval({ model, route, protocol, mode = DEFAULT_TOOL_RETRIEVAL_MODE, apiVersion } = {}) {
  if (mode !== 'explicit' && mode !== 'auto') return false
  return supportsInteractionsMidConvoUpdate({ model, route, protocol, apiVersion })
}
export const LEVELS = ['low', 'medium', 'high']
export const HYDROGEN_LEVELS = [...LEVELS, 'xhigh']
export const HELIUM_LEVELS = ['minimal', ...HYDROGEN_LEVELS]

export function levelsForModel(modelId) {
  const model = resolveOfficialGemini4Model(modelId)
  if (model?.family === 'helium') return HELIUM_LEVELS
  return model?.supportsXhigh ? HYDROGEN_LEVELS : LEVELS
}

export function reasoningRequirement(modelId) {
  const levels = levelsForModel(modelId)
  if (levels === HELIUM_LEVELS) return 'Gemini Helium requires minimal, low, medium, high, or xhigh thinking.'
  return levels === HYDROGEN_LEVELS ? 'Gemini 4 (Hydrogen / Neon) requires low, medium, high, or xhigh thinking.' : 'Gemini 4 Carbon requires low, medium, or high thinking.'
}

export function defaultReasoningForModel(modelId) {
  const official = resolveOfficialGemini4Model(modelId)
  if (official) return official.supportsXhigh ? 'high' : 'medium'
  return /cyber-permissive/i.test(String(modelId ?? '')) ? 'high' : 'medium'
}
/** 统一校验 thinking/reasoning 双字段，显式非法或双字段互相冲突时当场失败，避免静默回退默认值。 */
export function resolveGemini4ReasoningLevel(options, modelId, fallback = defaultReasoningForModel(modelId)) {
  const allowed = levelsForModel(modelId)
  const supportsXhigh = allowed.includes('xhigh')
  const validInputs = new Set([...allowed, 'max'])
  const normalize = value => {
    if (value === undefined) return undefined
    if (typeof value !== 'string') return null
    const lower = value.toLowerCase()
    return validInputs.has(lower) ? lower : null
  }
  const hasEffort = options?.reasoningEffort !== undefined
  const hasReasoning = options?.reasoning !== undefined
  const effort = hasEffort ? normalize(options.reasoningEffort) : undefined
  const reasoning = hasReasoning ? normalize(options.reasoning) : undefined
  if (hasEffort && effort === null) return { ok: false, errorType: 'unsupported', effort: options.reasoningEffort, supportsXhigh }
  if (hasReasoning && reasoning === null) return { ok: false, errorType: 'unsupported', effort: options.reasoning, supportsXhigh }
  if (effort !== undefined && reasoning !== undefined && effort !== 'max' && reasoning !== 'max' && effort !== reasoning) {
    return { ok: false, errorType: 'conflict', reasoning, reasoningEffort: effort, supportsXhigh }
  }
  const requested = effort === 'max' || reasoning === 'max'
    ? 'max'
    : (effort ?? reasoning ?? (typeof fallback === 'string' ? fallback.toLowerCase() : fallback))
  const level = requested === 'max' ? (supportsXhigh ? 'xhigh' : 'high') : requested
  if (!allowed.includes(level)) return { ok: false, errorType: 'unsupported', effort: requested, supportsXhigh }
  return { ok: true, level, supportsXhigh }
}
export const contentHash = content => createHash('sha256').update(JSON.stringify(content)).digest('hex')
export const historyHash = messages => contentHash(messages.map(m => ({ role: m.role, content: m.content, toolCallId: m.toolCallId, isError: m.isError })))
const copy = value => JSON.parse(JSON.stringify(value))
const FORGED_THINKING_PREFIX_RE = /^\s*(?:\[:thinking:\]|\[thinking\]|思考过程[:：]\r?\n)\s*/i
const FORGED_PASS_SUFFIX_RE = /^[\s\S]*?(\[\s*PASS\s*\])\s*$/i
const FORGED_TOOL_CALL_TAIL_RE = /(?:\r?\n)?(?<!`)\[Previously executed tool [\w.-]+; call [^\]]+\](?: \([^)\r\n]*\))?\r?\n\{[\s\S]*$/
const THINKING_TRANSITION_RE = /^[\s\S]*?(?:(?:来，(?:我们)?|让我们|我们先)?(?:先发一句简短(?:提示|回复|确认)|用一句话说明要[^\n。！]*|先在群里(?:回复|回)一句短话|先调一次 `ops_bash`[^\n。！]*|不需要调工具，直接简明扼要回复群聊|无需在这里自己调工具[^\n。！]*|直接把这份完整诊断报告发出来[^\n。！]*|让我组织好清晰、简明的话术[^\n。！]*|开始撰写回复)[^\n。！]*[。！]|Let's (?:run|call|update) [^\n!]+!)\s*/
const CHECKPOINT_THINKING_TEST_RE = /(\[Checkpoint \d+\]\r?\n)\s*(?:\[:thinking:\]|\[thinking\]|思考过程[:：]\r?\n)[\s\S]*?(?=##\s)/
const CHECKPOINT_THINKING_RE = /(\[Checkpoint \d+\]\r?\n)\s*(?:\[:thinking:\]|\[thinking\]|思考过程[:：]\r?\n)[\s\S]*?(?=##\s)/g
export function hasPollutedAssistantText(text) {
  return typeof text === 'string' && (FORGED_THINKING_PREFIX_RE.test(text) || FORGED_TOOL_CALL_TAIL_RE.test(text))
}
export function hasPollutedCheckpointText(text) {
  return typeof text === 'string' && text.includes('[Checkpoint ') && CHECKPOINT_THINKING_TEST_RE.test(text)
}
export function scrubPollutedCheckpointText(text) {
  if (typeof text !== 'string' || !text.includes('[Checkpoint ')) return text
  return text.replace(CHECKPOINT_THINKING_RE, '$1')
}
export function scrubPollutedAssistantText(text) {
  if (typeof text !== 'string') return text
  let next = text
  if (FORGED_TOOL_CALL_TAIL_RE.test(next)) next = next.replace(FORGED_TOOL_CALL_TAIL_RE, '').trimEnd()
  if (FORGED_THINKING_PREFIX_RE.test(next)) {
    const passMatch = next.match(FORGED_PASS_SUFFIX_RE)
    if (passMatch) return passMatch[1]
    const stripped = next.replace(FORGED_THINKING_PREFIX_RE, '')
    const afterTransition = stripped.replace(THINKING_TRANSITION_RE, '').trimStart()
    next = afterTransition.length > 0 && afterTransition.length < stripped.length ? afterTransition : stripped
  }
  return next
}
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}
function isValidReplayContentBlock(block) {
  if (!isPlainObject(block) || typeof block.type !== 'string') return false
  if (block.type === 'text') return typeof block.text === 'string'
  if (MEDIA_CONTENT_TYPES.has(block.type)) {
    const hasData = block.data !== undefined
    const hasUri = block.uri !== undefined
    if (!hasData && !hasUri) return false
    if (hasData && (typeof block.data !== 'string' || !block.data.length)) return false
    if (hasUri && (typeof block.uri !== 'string' || !block.uri.length)) return false
    if (block.mime_type !== undefined && (typeof block.mime_type !== 'string' || !block.mime_type.length)) return false
    return true
  }
  return false
}
function isValidReplayStep(step) {
  if (!isPlainObject(step) || !ALLOWED_REPLAY_STEP_TYPES.has(step.type)) return false
  if (step.signature !== undefined && typeof step.signature !== 'string') return false
  if (step.type === 'tool_search_call' || step.type === 'processing_call') {
    if (typeof step.id !== 'string' || !step.id.length) return false
    if (step.type === 'tool_search_call' && step.arguments !== undefined) {
      if (!isPlainObject(step.arguments)) return false
      if (step.arguments.function_names !== undefined && (!Array.isArray(step.arguments.function_names) || step.arguments.function_names.some(n => typeof n !== 'string'))) return false
    }
    return true
  }
  if (step.type === 'tool_search_result' || step.type === 'processing_result') {
    if (typeof step.call_id !== 'string' || !step.call_id.length) return false
    if (step.type === 'tool_search_result' && step.result !== undefined) {
      if (!Array.isArray(step.result) || step.result.some(item => !isPlainObject(item))) return false
    }
    return true
  }
  if (step.type === 'model_output' && step.content !== undefined) {
    if (!Array.isArray(step.content) || step.content.some(block => !isValidReplayContentBlock(block))) return false
  }
  if (step.type === 'thought' && step.summary !== undefined) {
    if (!Array.isArray(step.summary) || step.summary.some(block => !isValidReplayContentBlock(block))) return false
  }
  return true
}
function normalizeToolChoiceMode(mode) {
  if (typeof mode !== 'string') return null
  if (mode === 'required') return 'any'
  return ALLOWED_TOOL_CHOICES.has(mode) ? mode : null
}
function normalizeToolChoice(toolChoice) {
  if (toolChoice === undefined) return undefined
  if (typeof toolChoice === 'string') {
    const mode = normalizeToolChoiceMode(toolChoice)
    if (mode) return mode
    throw new Error('Invalid Interactions toolChoice option.')
  }
  if (isPlainObject(toolChoice)) {
    if (Object.hasOwn(toolChoice, 'allowed_tools')) {
      const allowed = toolChoice.allowed_tools
      if (isPlainObject(allowed)) {
        const cloned = copy(toolChoice)
        if (allowed.mode !== undefined) {
          const mode = normalizeToolChoiceMode(allowed.mode)
          if (!mode) throw new Error('Invalid Interactions toolChoice.allowed_tools.mode option.')
          cloned.allowed_tools.mode = mode
        }
        if (allowed.tools !== undefined && (!Array.isArray(allowed.tools) || allowed.tools.some(name => typeof name !== 'string' || !name))) {
          throw new Error('Invalid Interactions toolChoice.allowed_tools.tools option.')
        }
        return cloned
      }
      if (Array.isArray(allowed) && allowed.every(name => typeof name === 'string' && name.length > 0)) {
        return copy(toolChoice)
      }
      throw new Error('Invalid Interactions toolChoice option.')
    }
    if ((toolChoice.type === 'function' || toolChoice.type === 'tool') && typeof toolChoice.name === 'string' && toolChoice.name.trim().length > 0) {
      return { allowed_tools: { mode: 'any', tools: [toolChoice.name] } }
    }
    if (toolChoice.type === 'function' && isPlainObject(toolChoice.function) && typeof toolChoice.function.name === 'string' && toolChoice.function.name.trim().length > 0) {
      return { allowed_tools: { mode: 'any', tools: [toolChoice.function.name] } }
    }
    if (typeof toolChoice.toolName === 'string' && toolChoice.toolName.trim().length > 0) {
      return { allowed_tools: { mode: 'any', tools: [toolChoice.toolName] } }
    }
  }
  throw new Error('Invalid Interactions toolChoice option.')
}
export function canonicalizeJsonKeys(value, maxDepth = 64) {
  const limit = Number.isSafeInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 64
  const ancestors = new Set()
  const visit = (node, depth) => {
    if (node === null || typeof node !== 'object') return node
    if (depth >= limit || ancestors.has(node)) return node
    if (Array.isArray(node)) {
      ancestors.add(node)
      try {
        const out = new Array(node.length)
        for (let i = 0; i < node.length; i++) out[i] = visit(node[i], depth + 1)
        return out
      } finally {
        ancestors.delete(node)
      }
    }
    if (!isPlainObject(node)) return node
    ancestors.add(node)
    try {
      const out = {}
      const keys = Object.keys(node).sort()
      for (const key of keys) {
        Object.defineProperty(out, key, {
          value: visit(node[key], depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
      return out
    } finally {
      ancestors.delete(node)
    }
  }
  return visit(value, 0)
}
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.filter(k => value[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}'
}
function isConsistentNativeReplaySteps(steps, visibleCalls) {
  if (!Array.isArray(steps)) return false
  const seenToolSearchCalls = new Set()
  const seenProcessingCalls = new Set()
  const replayFnCalls = []
  for (const step of steps) {
    if (!isValidReplayStep(step)) return false
    if (step.type === 'tool_search_call') {
      seenToolSearchCalls.add(step.id)
    } else if (step.type === 'tool_search_result') {
      if (!seenToolSearchCalls.has(step.call_id)) return false
    } else if (step.type === 'processing_call') {
      seenProcessingCalls.add(step.id)
    } else if (step.type === 'processing_result') {
      if (!seenProcessingCalls.has(step.call_id)) return false
    } else if (step.type === 'function_call') {
      replayFnCalls.push(step)
    }
  }
  if (replayFnCalls.length !== visibleCalls.length) return false
  for (let i = 0; i < visibleCalls.length; i++) {
    const rc = replayFnCalls[i]
    const vc = visibleCalls[i]
    const rcId = rc.id ?? rc.call_id
    if (typeof rcId !== 'string' || !rcId || rcId !== vc.id) return false
    if (typeof rc.name !== 'string' || !rc.name || rc.name !== vc.name) return false
    let rcArgs, vcArgs
    try {
      rcArgs = argsOf(rc.arguments ?? {})
      vcArgs = argsOf(vc.arguments ?? {})
    } catch {
      return false
    }
    if (canonicalJson(rcArgs) !== canonicalJson(vcArgs)) return false
  }
  return true
}
function hasTrailingFunctionResultInCurrentTurn(inputSteps) {
  for (let i = inputSteps.length - 1; i >= 0; i--) {
    const type = inputSteps[i]?.type
    if (type === 'function_result') return true
    if (ALLOWED_REPLAY_STEP_TYPES.has(type)) return false
  }
  return false
}
function extractToolSearchReferencedNames(steps) {
  const names = new Set()
  const parsedResultCallIds = new Set()
  let hasUnparseableSearchStep = false
  if (!Array.isArray(steps)) return { names, hasUnparseableSearchStep }
  for (const step of steps) {
    if (step?.type !== 'tool_search_result') continue
    if (!Array.isArray(step.result)) {
      hasUnparseableSearchStep = true
      continue
    }
    let allItemsNamed = true
    for (const item of step.result) {
      if (!isPlainObject(item)) {
        allItemsNamed = false
        hasUnparseableSearchStep = true
        continue
      }
      const name = typeof item.name === 'string' && item.name.length > 0
        ? item.name
        : (typeof item.function?.name === 'string' && item.function.name.length > 0
            ? item.function.name
            : (typeof item.tool_name === 'string' && item.tool_name.length > 0 ? item.tool_name : null))
      if (name) {
        names.add(name)
      } else {
        allItemsNamed = false
        hasUnparseableSearchStep = true
      }
    }
    if (allItemsNamed && typeof step.call_id === 'string' && step.call_id.length > 0) {
      parsedResultCallIds.add(step.call_id)
    }
  }
  for (const step of steps) {
    if (step?.type !== 'tool_search_call') continue
    const fnNames = step.arguments?.function_names
    if (Array.isArray(fnNames)) {
      for (const name of fnNames) {
        if (typeof name === 'string' && name.length > 0) names.add(name)
      }
    } else if (!(typeof step.id === 'string' && parsedResultCallIds.has(step.id))) {
      hasUnparseableSearchStep = true
    }
  }
  return { names, hasUnparseableSearchStep }
}
function validateAndSplitRawTools(rawTools) {
  if (!rawTools?.length) return { nonSearchTools: [], hasExplicitServerToolSearch: false }
  let toolSearchCount = 0
  let hasExplicitServerToolSearch = false
  const nonSearchTools = []
  for (const tool of rawTools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
      throw new Error('Invalid Interactions tool declaration.')
    }
    if (tool.type === 'tool_search') {
      toolSearchCount++
      if (toolSearchCount > 1) throw new Error('Interactions request allows at most one tool_search tool.')
      if (tool.execution === 'client') {
        throw new Error('Client-side tool_search execution is not supported; only server-side tool_search is supported.')
      }
      if (tool.execution !== undefined && tool.execution !== 'server') {
        throw new Error('Invalid tool_search execution mode.')
      }
      const extraKeys = Object.keys(tool).filter(k => k !== 'type' && k !== 'execution' && tool[k] !== undefined)
      if (extraKeys.length > 0) {
        throw new Error('Server-side tool_search must not specify name, description, parameters, or other client fields.')
      }
      hasExplicitServerToolSearch = true
      continue
    }
    if (tool.type === 'mcp_server') {
      throw new Error('Remote mcp_server tools are not supported in Interactions; declare local function tools instead.')
    }
    nonSearchTools.push(tool)
  }
  return { nonSearchTools, hasExplicitServerToolSearch }
}
function resolveToolRetrievalContext({ model, route, retrievalMode, effectiveToolChoice, apiVersion }) {
  const disablesServerRetrieval =
    effectiveToolChoice === 'auto' ||
    effectiveToolChoice === 'none' ||
    (isPlainObject(effectiveToolChoice) && ['auto', 'none'].includes(effectiveToolChoice.allowed_tools?.mode))
  const pinnedTools = new Set(
    isPlainObject(effectiveToolChoice)
      ? (Array.isArray(effectiveToolChoice.allowed_tools)
          ? effectiveToolChoice.allowed_tools
          : Array.isArray(effectiveToolChoice.allowed_tools?.tools) ? effectiveToolChoice.allowed_tools.tools : [])
      : [],
  )
  const serverRetrievalEnabled = !disablesServerRetrieval && supportsInteractionsToolRetrieval({
    model,
    route,
    protocol: 'interactions',
    mode: retrievalMode,
    apiVersion,
  })
  return { serverRetrievalEnabled, pinnedTools }
}
function serializeInteractionFunctionTool(tool, { serverRetrievalEnabled, retrievalMode, totalTools, pinnedTools }) {
  const explicitDefer = tool.deferLoading !== undefined ? tool.deferLoading : tool.defer_loading
  const isPinned = typeof tool.name === 'string' && pinnedTools.has(tool.name)
  const shouldDefer = serverRetrievalEnabled && !isPinned && (
    retrievalMode === 'auto'
      ? (explicitDefer === true || (explicitDefer !== false && totalTools >= 2 && !CORE_RESIDENT_TOOL_SET.has(tool.name)))
      : explicitDefer === true
  )
  const rawShort = tool.shortDescription ?? tool.short_description
  const shortDescription = shouldDefer && typeof rawShort === 'string' && rawShort.trim().length > 0 ? rawShort : undefined
  return {
    shouldDefer,
    serialized: {
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters === undefined ? undefined : canonicalizeJsonKeys(copy(tool.parameters)),
      ...(shouldDefer ? { defer_loading: true } : {}),
      ...(shortDescription !== undefined ? { short_description: shortDescription } : {}),
    },
  }
}
function prepareInteractionTools(rawTools, { model, route, retrievalMode, effectiveToolChoice, apiVersion }) {
  const deferredToolNames = new Set()
  const { nonSearchTools, hasExplicitServerToolSearch } = validateAndSplitRawTools(rawTools)
  if (!nonSearchTools.length && !hasExplicitServerToolSearch) return { tools: undefined, deferredToolNames }
  const { serverRetrievalEnabled, pinnedTools } = resolveToolRetrievalContext({
    model,
    route,
    retrievalMode,
    effectiveToolChoice,
    apiVersion,
  })
  const totalTools = nonSearchTools.length
  const serializedNonSearch = nonSearchTools.map(tool => {
    const { shouldDefer, serialized } = serializeInteractionFunctionTool(tool, {
      serverRetrievalEnabled,
      retrievalMode,
      totalTools,
      pinnedTools,
    })
    if (shouldDefer && typeof tool.name === 'string') deferredToolNames.add(tool.name)
    return serialized
  })
  if (deferredToolNames.size > 0 || (hasExplicitServerToolSearch && serverRetrievalEnabled)) {
    return { tools: [{ type: 'tool_search' }, ...serializedNonSearch], deferredToolNames }
  }
  return { tools: serializedNonSearch.length ? serializedNonSearch : undefined, deferredToolNames }
}
function hasDeferredAddedTools(step) {
  return (
    step?.type === 'system_input' &&
    Array.isArray(step.added_tools) &&
    step.added_tools.some(tool => tool && typeof tool === 'object' && ('defer_loading' in tool || 'short_description' in tool))
  )
}
function stripDeferFromSystemInputStep(step) {
  if (!hasDeferredAddedTools(step)) return step
  return {
    ...step,
    added_tools: step.added_tools.map(tool => {
      if (!tool || typeof tool !== 'object') return tool
      const { defer_loading: _dl, short_description: _sd, ...clean } = tool
      return clean
    }),
  }
}
export function degradeToolSearchInputSteps(input) {
  if (
    !Array.isArray(input) ||
    !input.some(s => s?.type === 'tool_search_call' || s?.type === 'tool_search_result' || hasDeferredAddedTools(s))
  ) return input
  const degraded = []
  const degradedCalls = new Map()
  let idx = 0
  while (idx < input.length) {
    const step = input[idx]
    if (step?.type === 'user_input') {
      degraded.push(step)
      idx++
      continue
    }
    if (step?.type === 'system_input') {
      degraded.push(stripDeferFromSystemInputStep(step))
      idx++
      continue
    }
    if (step?.type === 'function_result') {
      const queue = degradedCalls.get(step.call_id)
      const degradedInfo = queue?.shift()
      if (queue && queue.length === 0) degradedCalls.delete(step.call_id)
      if (degradedInfo !== undefined) {
        const rawParts = Array.isArray(step.result) ? step.result : [{ type: 'text', text: '[Tool completed without output.]' }]
        const resultParts = degradedInfo.name === SLICE_TOOL_NAME
          ? rawParts.map(part => {
              if (part && typeof part === 'object' && (part.processing !== undefined || ['document', 'video', 'audio'].includes(part.type))) {
                return { type: 'text', text: '[File slice omitted after tool-search downgrade]' }
              }
              return part
            })
          : rawParts
        degraded.push({
          type: 'user_input',
          content: [{ type: 'text', text: degradedInfo.header + '\n[Result of previously executed tool call ' + step.call_id + (step.is_error ? '; error' : '') + ']' }, ...resultParts],
        })
      } else {
        degraded.push(step)
      }
      idx++
      continue
    }
    const turnStart = idx
    while (
      idx < input.length &&
      input[idx]?.type !== 'user_input' &&
      input[idx]?.type !== 'system_input' &&
      input[idx]?.type !== 'function_result'
    ) idx++
    const turnSteps = input.slice(turnStart, idx)
    if (!turnSteps.some(s => s?.type === 'tool_search_call' || s?.type === 'tool_search_result')) {
      degraded.push(...turnSteps)
      continue
    }
    const textContent = []
    for (const s of turnSteps) {
      if (s?.type === 'model_output' && Array.isArray(s.content)) {
        for (const block of s.content) if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) textContent.push({ type: 'text', text: block.text })
      } else if (s?.type === 'function_call') {
        const callId = s.id ?? s.call_id
        if (callId) {
          let queue = degradedCalls.get(callId)
          if (!queue) {
            queue = []
            degradedCalls.set(callId, queue)
          }
          queue.push({
            name: s.name,
            header: '[Previously executed tool ' + s.name + '; call ' + callId + ']\n' + JSON.stringify(s.arguments ?? {}),
          })
        }
      }
    }
    degraded.push({ type: 'model_output', content: textContent.length ? textContent : [{ type: 'text', text: '[Previous model reasoning omitted.]' }] })
  }
  return degraded
}
export function downgradeToolChoiceToAuto(requestBody) {
  const next = copy(requestBody)
  if (!isPlainObject(next.generation_config)) next.generation_config = {}
  if (Array.isArray(next.tools)) {
    next.tools = next.tools
      .filter(tool => !(tool?.type === 'tool_search' && tool?.execution !== 'client'))
      .map(tool => {
        if (!tool || typeof tool !== 'object') return tool
        const { defer_loading: _dl, short_description: _sd, ...clean } = tool
        return clean
      })
    if (next.tools.length === 0) {
      delete next.tools
      delete next.generation_config.tool_choice
      if (Array.isArray(next.input)) next.input = degradeToolSearchInputSteps(next.input)
      return next
    }
  }
  if (Array.isArray(next.input)) next.input = degradeToolSearchInputSteps(next.input)
  next.generation_config.tool_choice = 'auto'
  return next
}
function argsOf(value) {
  const args = typeof value === 'string' ? JSON.parse(value) : value
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Function arguments must be a complete JSON object.')
  return args
}
async function contentOf(blocks, settings, scrubText = false, deferredToolNames = null) {
  const content=[]
  for (const block of blocks ?? []) {
    if (block.type === 'text') {
      const text = scrubText ? scrubPollutedAssistantText(block.text) : block.text
      if (!scrubText || text.length > 0) content.push({type:'text',text})
    }
    else if (block.type === 'image') {
      if (!settings.resolveImage) throw new Error('Interactions image input needs the host attachment resolver.')
      const image=await settings.resolveImage(block)
      if (!image || image.type !== 'image' || !image.mime_type || (!image.data && !image.uri)) throw new Error('Invalid resolved Interactions image.')
      content.push(image)
    } else if (block.type === 'file') throw new Error('File references must be resolved by the host before Interactions dispatch.')
    else if (block.type === 'tool-addition') {
      if (deferredToolNames?.has(block.toolName)) continue
      content.push({type:'text',text:'[Tool availability update: '+block.type+' '+block.toolName+']'})
    } else if (block.type === 'tool-removal') {
      content.push({type:'text',text:'[Tool availability update: '+block.type+' '+block.toolName+']'})
    }
    else if (block.type !== 'reasoning' && block.type !== 'tool-call') throw new Error('Unsupported Interactions input content type.')
  }
  return content
}

function isOmittedModel(value) {
  return value === undefined || value === null || value === ''
}
function hasFollowingAssistant(messages, position) {
  for (let i = position + 1; i < messages.length; i++) {
    if (messages[i]?.role === 'assistant') return true
  }
  return false
}
function findUnclaimedToolResultIndex(messages, startIndex, toolCallId, claimedToolIndices) {
  for (let i = startIndex; i < messages.length; i++) {
    const msg = messages[i]
    if (msg?.role === 'assistant') break
    if (claimedToolIndices.has(i)) continue
    if (msg?.role === 'tool' && msg.toolCallId === toolCallId) return i
  }
  return -1
}

// The local DSH history is authoritative. No previous_interaction_id is reused.
// Native replay steps are bound to the exact visible blocks, model and provider.
// Completed foreign-protocol tool rounds become a textual transcript, never
// forged function calls or fake thought signatures.
export async function buildInteractionRequest(options, settings = {}) {
  const rawMax = options.maxTokens !== undefined
    ? options.maxTokens
    : (settings.maxTokens !== undefined ? settings.maxTokens : 65536)
  const hasExplicitUpstream = !isOmittedModel(settings.upstreamModel)
  const hasExplicitOption = !isOmittedModel(options.model)
  const resolvedUpstream = hasExplicitUpstream ? resolveOfficialGemini4Model(settings.upstreamModel) : null
  if (hasExplicitUpstream && !resolvedUpstream) {
    throw new Error(`Unknown Gemini 4 official model: ${String(settings.upstreamModel)}`)
  }
  const resolvedOption = hasExplicitOption ? resolveOfficialGemini4Model(options.model) : null
  if (hasExplicitOption && !resolvedOption) {
    throw new Error(`Unknown Gemini 4 official model: ${String(options.model)}`)
  }
  if (resolvedUpstream && resolvedOption && resolvedUpstream.upstreamModel !== resolvedOption.upstreamModel) {
    throw new Error('Conflicting Gemini 4 models in Interactions request.')
  }
  const upstreamModel = resolvedUpstream?.upstreamModel ?? resolvedOption?.upstreamModel ?? DEFAULT_OFFICIAL_MODEL
  const resolvedReasoning = resolveGemini4ReasoningLevel(options, upstreamModel, settings.reasoning ?? defaultReasoningForModel(upstreamModel))
  for (const flag of [settings.background, settings.store]) if (flag !== undefined && typeof flag !== 'boolean') throw new Error('Interactions background and storage consent must be booleans.')
  if (!Number.isSafeInteger(rawMax) || rawMax<1 || rawMax>1048576) throw new Error('Invalid Interactions output token budget.')
  const max = settings.longDecode === false ? Math.min(rawMax, 65536) : rawMax
  if (!resolvedReasoning.ok) {
    if (resolvedReasoning.errorType === 'conflict') {
      throw new Error('Conflicting reasoning and reasoningEffort options in Interactions request.')
    }
    throw new Error(reasoningRequirement(upstreamModel))
  }
  const level = resolvedReasoning.level
  if (settings.background && !settings.store) throw new Error('Background Interactions requires explicit storage consent.')
  if (max>65536 && !settings.background) throw new Error('Interactions above 65,536 tokens requires background execution.')
  if (max>65536 && settings.route==='google-vertex') throw new Error('Vertex Interactions long decode is not verified; use GenerateContent.')
  const explicitToolChoice = normalizeToolChoice(options.toolChoice)
  const effectiveToolChoice = explicitToolChoice ?? 'validated'
  const rawRetrievalMode = settings.interactionsToolRetrieval ?? settings.toolRetrieval
  const retrievalMode = TOOL_RETRIEVAL_MODES.includes(rawRetrievalMode) ? rawRetrievalMode : DEFAULT_TOOL_RETRIEVAL_MODE
  const { serverRetrievalEnabled, pinnedTools } = resolveToolRetrievalContext({
    model: options.model || upstreamModel,
    route: settings.route,
    retrievalMode,
    effectiveToolChoice,
    apiVersion: settings.apiVersion,
  })
  const midConvoEnabled = supportsInteractionsMidConvoUpdate({
    model: options.model || upstreamModel,
    route: settings.route,
    protocol: 'interactions',
    apiVersion: settings.apiVersion,
  })
  const messages = options.messages
  const input = [], system = options.system ? [options.system] : [], toolPlansByIndex = new Map(), claimedToolIndices = new Set()
  let preparedTools

  const pushUserInput = async userMsg => {
    const blocks = Array.isArray(userMsg.content)
      ? userMsg.content.map(b => b?.type === 'text' && hasPollutedCheckpointText(b.text) ? { ...b, text: scrubPollutedCheckpointText(b.text) } : b)
      : userMsg.content
    input.push({ type: 'user_input', content: await contentOf(blocks, settings) })
  }

  if (!midConvoEnabled) {
    const { tools: legacyTools, deferredToolNames } = prepareInteractionTools(options.tools, {
      model: options.model || upstreamModel,
      route: settings.route,
      retrievalMode,
      effectiveToolChoice,
      apiVersion: settings.apiVersion,
    })
    preparedTools = legacyTools
    const hasServerToolSearch = Boolean(preparedTools?.some(t => t?.type === 'tool_search' && t?.execution !== 'client'))
    for (const [position, message] of messages.entries()) {
      if (message.role === 'system' || message.role === 'developer') {
        const parts = await contentOf(message.content, settings, false, deferredToolNames)
        if (parts.some(p => p.type !== 'text')) throw new Error('System instructions must be text.')
        if (parts.length > 0) system.push(parts.map(p => p.text).join('\n'))
        continue
      }
      if (message.role === 'user') {
        await pushUserInput(message)
        continue
      }
      if (message.role === 'assistant') {
        const replay = message.source?.replayState?.response
        const polluted = message.content.some(b => b?.type === 'text' && hasPollutedAssistantText(b.text))
        const calls = message.content.filter(b => b.type === 'tool-call')
        const hasReplayToolSearch = Array.isArray(replay?.steps) && replay.steps.some(s => s?.type === 'tool_search_call' || s?.type === 'tool_search_result')
        const native = !polluted && replay?.api === INTERACTIONS_REPLAY_API && replay.provider === options.provider && replay.model === options.model && replay.route === settings.route && replay.contentHash === contentHash(message.content) && replay.historyHash === historyHash(messages.slice(0, position)) && (hasServerToolSearch || !hasReplayToolSearch) && isConsistentNativeReplaySteps(replay.steps, calls)
        for (const call of calls) {
          const matchIndex = findUnclaimedToolResultIndex(messages, position + 1, call.id, claimedToolIndices)
          if (!native && matchIndex === -1) {
            throw new Error('An unfinished foreign or edited tool call cannot be replayed through Interactions.')
          }
          if (native && matchIndex === -1 && hasFollowingAssistant(messages, position)) {
            throw new Error('An incomplete Interactions tool turn cannot precede another assistant turn.')
          }
          if (matchIndex !== -1) {
            claimedToolIndices.add(matchIndex)
            toolPlansByIndex.set(matchIndex, {
              name: call.name,
              mode: native ? 'native' : '[Previously executed tool ' + call.name + '; call ' + call.id + ']\n' + JSON.stringify(argsOf(call.arguments)),
            })
          }
        }
        if (native) {
          input.push(...copy(replay.steps))
        } else {
          const content = await contentOf(message.content, settings, true)
          input.push({ type: 'model_output', content: content.length ? content : [{ type: 'text', text: '[Previous model reasoning omitted.]' }] })
        }
        continue
      }
      if (message.role === 'tool') {
        const content = await contentOf(message.content, settings)
        const entry = toolPlansByIndex.get(position)
        if (entry) toolPlansByIndex.delete(position)
        if (entry?.mode === 'native') input.push({ type: 'function_result', call_id: message.toolCallId, name: entry.name, is_error: Boolean(message.isError), result: content.length ? content : [{ type: 'text', text: '[Tool completed without output.]' }] })
        else input.push({ type: 'user_input', content: [{ type: 'text', text: (typeof entry?.mode === 'string' ? entry.mode + '\n' : '') + '[Result of previously executed tool call ' + message.toolCallId + (message.isError ? '; error' : '') + ']' }, ...content] })
        continue
      }
      throw new Error('Unsupported Interactions message role.')
    }
  } else {
    const { nonSearchTools: rawFunctionTools, hasExplicitServerToolSearch } = validateAndSplitRawTools(options.tools)
    const unifiedTotalTools = rawFunctionTools.length

    // Step 1: Locate first user message and initial Turn 1 boundary (P1 / P6)
    let firstUserIndex = messages.findIndex(m => m?.role === 'user')
    if (firstUserIndex === -1) firstUserIndex = messages.length

    let initialUserEnd = firstUserIndex
    while (initialUserEnd < messages.length && messages[initialUserEnd]?.role === 'user') {
      initialUserEnd++
    }

    let postInitEnd = initialUserEnd
    while (
      postInitEnd < messages.length &&
      (messages[postInitEnd]?.role === 'system' || messages[postInitEnd]?.role === 'developer')
    ) {
      postInitEnd++
    }

    let turn1PostUserStart = initialUserEnd
    let turn1PostUserEnd = initialUserEnd
    let midConvoStartIndex = initialUserEnd
    if (
      initialUserEnd < messages.length &&
      postInitEnd > initialUserEnd &&
      messages[postInitEnd]?.role !== 'user'
    ) {
      turn1PostUserStart = initialUserEnd
      turn1PostUserEnd = postInitEnd
      midConvoStartIndex = postInitEnd
    }

    // Step 2: Two-layer reconstruction of true tool schemas and Turn 1 baselineToolNames
    const rawToolNameSet = new Set(rawFunctionTools.map(t => t?.name).filter(n => typeof n === 'string'))
    const devMsgIds = new Set(
      messages.filter(m => m?.role === 'developer' && typeof m.id === 'string').map(m => m.id),
    )
    const historyBaselineNames = isPlainObject(options.toolHistory) && Array.isArray(options.toolHistory.tools)
      ? new Set(options.toolHistory.tools.map(t => t?.name).filter(n => typeof n === 'string'))
      : null
    const allHistoryToolsInRaw = Boolean(
      historyBaselineNames &&
      options.toolHistory.tools.every(t => typeof t?.name === 'string' && rawToolNameSet.has(t.name)),
    )
    const hasCompleteToolHistory = Boolean(
      historyBaselineNames &&
      Array.isArray(options.toolHistory.updates) &&
      options.toolHistory.tools.every(t => typeof t?.name === 'string') &&
      (
        options.toolHistory.updates.length === 0
          ? (allHistoryToolsInRaw && options.toolHistory.tools.length === rawFunctionTools.length)
          : options.toolHistory.updates.every(u => {
              if (!isPlainObject(u) || typeof u.messageId !== 'string') return false
              if (devMsgIds.has(u.messageId)) return true
              const additions = Array.isArray(u.additions) ? u.additions : []
              return allHistoryToolsInRaw && additions.length === 0
            })
      ),
    )

    const baselineSchemaByName = new Map()
    const latestSchemaByName = new Map()
    for (const t of rawFunctionTools) {
      if (typeof t?.name === 'string') {
        baselineSchemaByName.set(t.name, t)
        latestSchemaByName.set(t.name, t)
      }
    }
    const updatesByMessageId = new Map()
    if (hasCompleteToolHistory) {
      for (const t of options.toolHistory.tools) {
        if (typeof t?.name === 'string') {
          baselineSchemaByName.set(t.name, t)
          latestSchemaByName.set(t.name, t)
        }
      }
      for (const u of options.toolHistory.updates) {
        const additions = Array.isArray(u.additions) ? u.additions : []
        updatesByMessageId.set(u.messageId, additions)
        for (const t of additions) {
          if (typeof t?.name === 'string') latestSchemaByName.set(t.name, t)
        }
      }
    }

    const turn1Added = new Set()
    const turn1Removed = new Set()
    const collectTurn1Range = (start, end) => {
      for (let idx = start; idx < end; idx++) {
        const m = messages[idx]
        if (m?.role !== 'developer') continue
        for (const block of m.content ?? []) {
          if (block?.type === 'tool-addition' && typeof block.toolName === 'string') {
            turn1Added.add(block.toolName)
            turn1Removed.delete(block.toolName)
          } else if (block?.type === 'tool-removal' && typeof block.toolName === 'string') {
            turn1Removed.add(block.toolName)
            turn1Added.delete(block.toolName)
          }
        }
      }
    }
    collectTurn1Range(0, firstUserIndex)
    collectTurn1Range(turn1PostUserStart, turn1PostUserEnd)

    const firstMidAction = new Map()
    for (let idx = midConvoStartIndex; idx < messages.length; idx++) {
      const m = messages[idx]
      if (m?.role !== 'developer') continue
      for (const block of m.content ?? []) {
        if ((block?.type === 'tool-addition' || block?.type === 'tool-removal') && typeof block.toolName === 'string' && !firstMidAction.has(block.toolName)) {
          firstMidAction.set(block.toolName, block.type === 'tool-addition' ? 'addition' : 'removal')
        }
      }
    }

    let baselineToolNames
    if (hasCompleteToolHistory) {
      baselineToolNames = new Set(options.toolHistory.tools.map(t => t.name))
      for (const name of turn1Added) {
        if (latestSchemaByName.has(name)) {
          baselineToolNames.add(name)
          baselineSchemaByName.set(name, latestSchemaByName.get(name))
        }
      }
      for (const name of turn1Removed) {
        baselineToolNames.delete(name)
      }
    } else {
      const isDefBase = t => !turn1Removed.has(t.name) && (
        turn1Added.has(t.name) ||
        firstMidAction.get(t.name) === undefined ||
        firstMidAction.get(t.name) === 'removal' ||
        t.name === 'argon_inspect'
      )
      let lastDefBaseIdx = -1
      for (let i = 0; i < rawFunctionTools.length; i++) {
        if (isDefBase(rawFunctionTools[i])) lastDefBaseIdx = i
      }
      baselineToolNames = new Set()
      for (let i = 0; i < rawFunctionTools.length; i++) {
        const t = rawFunctionTools[i]
        if (!turn1Removed.has(t.name) && (isDefBase(t) || i < lastDefBaseIdx)) {
          baselineToolNames.add(t.name)
        }
      }
    }

    // P1-4: tool_choice applies only to initial top-level tools; promote any pinned tools
    // (that are declared and not removed in Turn 1) into baseline before state-machine traversal.
    for (const pinnedName of pinnedTools) {
      if (!baselineToolNames.has(pinnedName) && !turn1Removed.has(pinnedName) && latestSchemaByName.has(pinnedName)) {
        baselineToolNames.add(pinnedName)
        baselineSchemaByName.set(pinnedName, latestSchemaByName.get(pinnedName))
      }
    }

    const preBaselineList = []
    const preSeen = new Set()
    for (const rawTool of rawFunctionTools) {
      if (typeof rawTool?.name === 'string' && baselineToolNames.has(rawTool.name) && !preSeen.has(rawTool.name)) {
        preSeen.add(rawTool.name)
        preBaselineList.push(baselineSchemaByName.get(rawTool.name) ?? rawTool)
      }
    }
    for (const name of baselineToolNames) {
      if (!preSeen.has(name) && baselineSchemaByName.has(name)) {
        preSeen.add(name)
        preBaselineList.push(baselineSchemaByName.get(name))
      }
    }
    const preComputedDeferredNames = new Set()
    for (const schema of preBaselineList) {
      const { shouldDefer } = serializeInteractionFunctionTool(schema, {
        serverRetrievalEnabled,
        retrievalMode,
        totalTools: unifiedTotalTools,
        pinnedTools,
      })
      if (shouldDefer && typeof schema.name === 'string') preComputedDeferredNames.add(schema.name)
    }

    // Step 3: Initialize chronological schema map, P6 texts, and incremental tool state machine
    const currentSchemaByName = new Map(latestSchemaByName)
    if (hasCompleteToolHistory) {
      for (const t of options.toolHistory.tools) {
        if (typeof t?.name === 'string') currentSchemaByName.set(t.name, t)
      }
      for (let idx = 0; idx < firstUserIndex; idx++) {
        const m = messages[idx]
        if (m?.role === 'developer' && typeof m.id === 'string' && updatesByMessageId.has(m.id)) {
          for (const t of updatesByMessageId.get(m.id)) {
            if (typeof t?.name === 'string') currentSchemaByName.set(t.name, t)
          }
        }
      }
      for (let idx = turn1PostUserStart; idx < turn1PostUserEnd; idx++) {
        const m = messages[idx]
        if (m?.role === 'developer' && typeof m.id === 'string' && updatesByMessageId.has(m.id)) {
          for (const t of updatesByMessageId.get(m.id)) {
            if (typeof t?.name === 'string') currentSchemaByName.set(t.name, t)
          }
        }
      }
    }

    const turn1PostUserTexts = []
    for (let idx = turn1PostUserStart; idx < turn1PostUserEnd; idx++) {
      const m = messages[idx]
      const msgTexts = []
      for (const block of m?.content ?? []) {
        if (block?.type === 'text') {
          if (typeof block.text === 'string' && block.text.length > 0) msgTexts.push(block.text)
        } else if (block?.type === 'tool-addition' || block?.type === 'tool-removal' || block?.type === 'reasoning' || block?.type === 'tool-call') {
          continue
        } else {
          throw new Error('System instructions must be text.')
        }
      }
      if (msgTexts.length > 0) turn1PostUserTexts.push(msgTexts.join('\n'))
    }

    const activeToolNames = new Set(baselineToolNames)
    const everEmittedInAddedTools = new Set()
    const priorNativeToolSearchNames = new Set()
    let sawUnparseablePriorToolSearch = false
    let anyAddedToolDeferred = false
    let hasNativeReplayToolSearch = false

    const createEmptyPending = () => ({
      texts: [],
      activeBeforeWindow: new Set(activeToolNames),
      hadEffectiveRemoval: new Set(),
      hasActivity: false,
      announcedFallbackRemovals: new Set(),
      announcedFallbackDeferredAdds: new Set(),
    })
    let pending = createEmptyPending()

    const promoteBufferedToolToBaseline = toolName => {
      if (
        typeof toolName === 'string' &&
        pending.hasActivity &&
        activeToolNames.has(toolName) &&
        !pending.activeBeforeWindow.has(toolName) &&
        !baselineToolNames.has(toolName) &&
        !everEmittedInAddedTools.has(toolName)
      ) {
        baselineToolNames.add(toolName)
        const promotedSchema = currentSchemaByName.get(toolName) ?? latestSchemaByName.get(toolName)
        if (promotedSchema) baselineSchemaByName.set(toolName, promotedSchema)
        pending.activeBeforeWindow.add(toolName)
      }
    }

    const consumeSysOrDevIntoPending = msg => {
      pending.hasActivity = true
      if (msg?.role === 'developer' && typeof msg.id === 'string' && updatesByMessageId.has(msg.id)) {
        for (const t of updatesByMessageId.get(msg.id)) {
          if (typeof t?.name === 'string') currentSchemaByName.set(t.name, t)
        }
      }
      const msgTexts = []
      for (const block of msg?.content ?? []) {
        if (block?.type === 'text') {
          if (typeof block.text === 'string' && block.text.length > 0) msgTexts.push(block.text)
        } else if (block?.type === 'tool-addition') {
          if (typeof block.toolName === 'string' && !activeToolNames.has(block.toolName) && (currentSchemaByName.has(block.toolName) || latestSchemaByName.has(block.toolName))) {
            activeToolNames.add(block.toolName)
            pending.announcedFallbackRemovals.delete(block.toolName)
          }
        } else if (block?.type === 'tool-removal') {
          if (typeof block.toolName === 'string' && activeToolNames.has(block.toolName)) {
            activeToolNames.delete(block.toolName)
            pending.announcedFallbackDeferredAdds.delete(block.toolName)
            if (pending.activeBeforeWindow.has(block.toolName)) {
              pending.hadEffectiveRemoval.add(block.toolName)
            }
          }
        } else {
          throw new Error('System instructions must be text.')
        }
      }
      if (msgTexts.length > 0) pending.texts.push(msgTexts.join('\n'))
    }

    const flushPendingAsSystemInput = () => {
      if (!pending.hasActivity) return
      const applyCrossMessageUnparseableFallback = !hasCompleteToolHistory && sawUnparseablePriorToolSearch
      if (priorNativeToolSearchNames.size > 0 || applyCrossMessageUnparseableFallback) {
        for (const name of activeToolNames) {
          if (applyCrossMessageUnparseableFallback || priorNativeToolSearchNames.has(name)) {
            promoteBufferedToolToBaseline(name)
          }
        }
      }
      const removedNames = [...pending.activeBeforeWindow].filter(
        name => !activeToolNames.has(name) || pending.hadEffectiveRemoval.has(name),
      )
      const addedNames = [...activeToolNames].filter(
        name => !pending.activeBeforeWindow.has(name) || pending.hadEffectiveRemoval.has(name),
      )
      const removedTools = removedNames.map(name => ({ type: 'function', name }))
      const addedTools = addedNames.map(name => {
        const schema = currentSchemaByName.get(name) ?? latestSchemaByName.get(name)
        const { shouldDefer, serialized } = serializeInteractionFunctionTool(schema, {
          serverRetrievalEnabled,
          retrievalMode,
          totalTools: unifiedTotalTools,
          pinnedTools,
        })
        if (shouldDefer) anyAddedToolDeferred = true
        everEmittedInAddedTools.add(name)
        return serialized
      })
      const mergedText = pending.texts.join('\n\n')
      if (mergedText.length > 0 || removedTools.length > 0 || addedTools.length > 0) {
        const step = { type: 'system_input' }
        if (mergedText.length > 0) step.content = [{ type: 'text', text: mergedText }]
        if (addedTools.length > 0) step.added_tools = addedTools
        if (removedTools.length > 0) step.removed_tools = removedTools
        input.push(step)
      }
      pending = createEmptyPending()
    }

    const flushPendingAsFallbackReminder = () => {
      if (!pending.hasActivity) return
      const tailRemoved = [...pending.activeBeforeWindow].filter(
        name => !activeToolNames.has(name),
      )
      const tailAdded = [...activeToolNames].filter(
        name => !pending.activeBeforeWindow.has(name) || pending.hadEffectiveRemoval.has(name),
      )
      const reminderLines = [...pending.texts]
      for (const name of tailAdded) {
        if (!baselineToolNames.has(name) && !everEmittedInAddedTools.has(name)) {
          baselineToolNames.add(name)
          const promotedSchema = currentSchemaByName.get(name) ?? latestSchemaByName.get(name)
          if (promotedSchema) baselineSchemaByName.set(name, promotedSchema)
          pending.activeBeforeWindow.add(name)
          pending.hadEffectiveRemoval.delete(name)
        } else if (!pending.announcedFallbackDeferredAdds.has(name)) {
          pending.announcedFallbackDeferredAdds.add(name)
          reminderLines.push('[Tool availability update: ' + name + ' will become available on the next user turn]')
        }
      }
      for (const name of tailRemoved) {
        if (!pending.announcedFallbackRemovals.has(name)) {
          pending.announcedFallbackRemovals.add(name)
          reminderLines.push('[Tool availability update: tool-removal ' + name + ']')
        }
      }
      if (reminderLines.length > 0) {
        const escaped = reminderLines.join('\n\n').replaceAll('</system-reminder>', '<\\/system-reminder>')
        input.push({
          type: 'user_input',
          content: [{ type: 'text', text: '<system-reminder>\n' + escaped + '\n</system-reminder>' }],
        })
      }
      pending.texts = []
      const hasUnflushedToolDelta =
        [...pending.activeBeforeWindow].some(name => !activeToolNames.has(name) || pending.hadEffectiveRemoval.has(name)) ||
        [...activeToolNames].some(name => !pending.activeBeforeWindow.has(name) || pending.hadEffectiveRemoval.has(name))
      if (!hasUnflushedToolDelta) {
        pending = createEmptyPending()
      }
    }

    // Step 4: Main loop preserving original message indices for historyHash & toolPlansByIndex
    const consumedIndices = new Set()
    for (let idx = turn1PostUserStart; idx < turn1PostUserEnd; idx++) consumedIndices.add(idx)

    let appendedTurn1PostUserTexts = false
    const appendTurn1PostUserTextsOnce = () => {
      if (!appendedTurn1PostUserTexts && turn1PostUserTexts.length > 0) {
        appendedTurn1PostUserTexts = true
        system.push(...turn1PostUserTexts)
      }
    }

    const canReplayToolSearch = serverRetrievalEnabled && (rawFunctionTools.length > 0 || hasExplicitServerToolSearch || latestSchemaByName.size > 0)

    for (let position = 0; position < messages.length; position++) {
      if (consumedIndices.has(position)) continue
      const message = messages[position]

      if (position < firstUserIndex) {
        if (message.role === 'system' || message.role === 'developer') {
          const parts = await contentOf(message.content, settings, false, preComputedDeferredNames)
          if (parts.some(p => p.type !== 'text')) throw new Error('System instructions must be text.')
          if (parts.length > 0) system.push(parts.map(p => p.text).join('\n'))
          continue
        }
      }

      appendTurn1PostUserTextsOnce()

      if (message.role === 'system' || message.role === 'developer') {
        consumeSysOrDevIntoPending(message)
        continue
      }

      if (message.role === 'user') {
        if (position < initialUserEnd) {
          await pushUserInput(message)
          continue
        }
        let uEnd = position
        while (uEnd < messages.length && messages[uEnd]?.role === 'user') uEnd++
        let postEnd = uEnd
        while (
          postEnd < messages.length &&
          (messages[postEnd]?.role === 'system' || messages[postEnd]?.role === 'developer')
        ) {
          postEnd++
        }
        if (postEnd > uEnd && messages[postEnd]?.role !== 'user') {
          for (let k = uEnd; k < postEnd; k++) {
            consumeSysOrDevIntoPending(messages[k])
            consumedIndices.add(k)
          }
        }
        if (pending.hasActivity && !hasTrailingFunctionResultInCurrentTurn(input)) {
          flushPendingAsSystemInput()
        }
        for (let uIdx = position; uIdx < uEnd; uIdx++) {
          if (uIdx > position) consumedIndices.add(uIdx)
          await pushUserInput(messages[uIdx])
        }
        continue
      }

      if (message.role === 'assistant') {
        const replay = message.source?.replayState?.response
        const polluted = message.content.some(b => b?.type === 'text' && hasPollutedAssistantText(b.text))
        const calls = message.content.filter(b => b.type === 'tool-call')
        const hasReplayToolSearch = Array.isArray(replay?.steps) && replay.steps.some(s => s?.type === 'tool_search_call' || s?.type === 'tool_search_result')
        const native = !polluted && replay?.api === INTERACTIONS_REPLAY_API && replay.provider === options.provider && replay.model === options.model && replay.route === settings.route && replay.contentHash === contentHash(message.content) && replay.historyHash === historyHash(messages.slice(0, position)) && (canReplayToolSearch || !hasReplayToolSearch) && isConsistentNativeReplaySteps(replay.steps, calls)
        if (native && hasReplayToolSearch) {
          hasNativeReplayToolSearch = true
          const { names: searchedNames, hasUnparseableSearchStep } = extractToolSearchReferencedNames(replay.steps)
          for (const name of searchedNames) priorNativeToolSearchNames.add(name)
          if (hasUnparseableSearchStep) sawUnparseablePriorToolSearch = true
        }
        // Flush pending mid-loop updates chronologically before assistant turns so what Step 5
        // emitted at the tail of the prior request stays anchored in the prefix instead of
        // sliding to the tail on every subsequent tool-loop step.
        if (pending.hasActivity) {
          flushPendingAsFallbackReminder()
        }
        for (const call of calls) {
          const matchIndex = findUnclaimedToolResultIndex(messages, position + 1, call.id, claimedToolIndices)
          if (!native && matchIndex === -1) {
            throw new Error('An unfinished foreign or edited tool call cannot be replayed through Interactions.')
          }
          if (native && matchIndex === -1 && hasFollowingAssistant(messages, position)) {
            throw new Error('An incomplete Interactions tool turn cannot precede another assistant turn.')
          }
          if (matchIndex !== -1) {
            claimedToolIndices.add(matchIndex)
            toolPlansByIndex.set(matchIndex, {
              name: call.name,
              mode: native ? 'native' : '[Previously executed tool ' + call.name + '; call ' + call.id + ']\n' + JSON.stringify(argsOf(call.arguments)),
            })
          }
        }
        if (native) {
          input.push(...copy(replay.steps))
        } else {
          const content = await contentOf(message.content, settings, true)
          input.push({ type: 'model_output', content: content.length ? content : [{ type: 'text', text: '[Previous model reasoning omitted.]' }] })
        }
        continue
      }

      if (message.role === 'tool') {
        const content = await contentOf(message.content, settings)
        const entry = toolPlansByIndex.get(position)
        if (entry) toolPlansByIndex.delete(position)
        if (entry?.mode === 'native') input.push({ type: 'function_result', call_id: message.toolCallId, name: entry.name, is_error: Boolean(message.isError), result: content.length ? content : [{ type: 'text', text: '[Tool completed without output.]' }] })
        else input.push({ type: 'user_input', content: [{ type: 'text', text: (typeof entry?.mode === 'string' ? entry.mode + '\n' : '') + '[Result of previously executed tool call ' + message.toolCallId + (message.isError ? '; error' : '') + ']' }, ...content] })
        continue
      }

      throw new Error('Unsupported Interactions message role.')
    }

    appendTurn1PostUserTextsOnce()

    // Step 5: Absolute-tail P5 HTTP 400 fallback (never emit dangling system_input at tail)
    flushPendingAsFallbackReminder()

    // Step 6: Assemble top-level request.tools preserving declaration order (Red Line 3)
    const seenBaseline = new Set()
    const baselineList = []
    for (const rawTool of rawFunctionTools) {
      if (typeof rawTool?.name === 'string' && baselineToolNames.has(rawTool.name) && !seenBaseline.has(rawTool.name)) {
        seenBaseline.add(rawTool.name)
        baselineList.push(baselineSchemaByName.get(rawTool.name) ?? rawTool)
      }
    }
    for (const name of baselineToolNames) {
      if (!seenBaseline.has(name) && baselineSchemaByName.has(name)) {
        seenBaseline.add(name)
        baselineList.push(baselineSchemaByName.get(name))
      }
    }
    const serializedBaseline = []
    let baselineDeferredCount = 0
    for (const schema of baselineList) {
      const { shouldDefer, serialized } = serializeInteractionFunctionTool(schema, {
        serverRetrievalEnabled,
        retrievalMode,
        totalTools: unifiedTotalTools,
        pinnedTools,
      })
      if (shouldDefer) baselineDeferredCount++
      serializedBaseline.push(serialized)
    }
    const needServerToolSearch = serverRetrievalEnabled && (
      baselineDeferredCount > 0 || anyAddedToolDeferred || hasExplicitServerToolSearch || hasNativeReplayToolSearch
    )
    preparedTools = needServerToolSearch
      ? [{ type: 'tool_search' }, ...serializedBaseline]
      : (serializedBaseline.length > 0 ? serializedBaseline : undefined)

    const explicitRequiresTopLevelTools =
      explicitToolChoice === 'any' ||
      (
        isPlainObject(explicitToolChoice) &&
        Object.hasOwn(explicitToolChoice, 'allowed_tools') &&
        (
          Array.isArray(explicitToolChoice.allowed_tools) ||
          (isPlainObject(explicitToolChoice.allowed_tools) && (
            explicitToolChoice.allowed_tools.mode === undefined ||
            explicitToolChoice.allowed_tools.mode === 'any'
          ))
        )
      )
    const topLevelFunctionNames = new Set(serializedBaseline.map(t => t.name))
    if (explicitRequiresTopLevelTools && topLevelFunctionNames.size === 0) {
      throw new Error('Explicit Interactions toolChoice ("any" or allowed_tools) requires top-level function tools.')
    }
    if (explicitRequiresTopLevelTools || topLevelFunctionNames.size > 0) {
      for (const pinnedName of pinnedTools) {
        if (!topLevelFunctionNames.has(pinnedName)) {
          throw new Error(`Explicit Interactions toolChoice references tool "${pinnedName}" which is not declared in top-level tools.`)
        }
      }
    }
  }
  if (typeof settings.resolveToolSlices === 'function') {
    const parseSliceResult = resultBlocks => {
      if (!Array.isArray(resultBlocks)) return null
      const firstText = resultBlocks.find(b => b?.type === 'text' && typeof b.text === 'string')
      if (!firstText || !firstText.text.trim()) return null
      try {
        const parsed = JSON.parse(firstText.text)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    }
    const nativeSliceTargets = []
    for (let stepIdx = 0; stepIdx < input.length; stepIdx++) {
      const step = input[stepIdx]
      if (
        step?.type !== 'function_result' ||
        step.name !== SLICE_TOOL_NAME ||
        step.is_error ||
        typeof step.call_id !== 'string' ||
        !step.call_id.length
      ) {
        continue
      }
      const parsed = parseSliceResult(step.result)
      if (parsed?.ok === false) continue
      const key = String(stepIdx)
      nativeSliceTargets.push({
        step,
        key,
        entry: {
          key,
          callId: step.call_id,
          ...(typeof parsed?.sliceId === 'string' && parsed.sliceId.length > 0 ? { sliceId: parsed.sliceId } : {}),
          isError: false,
        },
      })
    }
    if (nativeSliceTargets.length > 0) {
      const rawResolved = settings.resolveToolSlices(nativeSliceTargets.map(t => t.entry))
      const resolvedSlices = typeof rawResolved?.then === 'function' ? await rawResolved : rawResolved
      if (resolvedSlices instanceof Map && resolvedSlices.size > 0) {
        const keyedByIndex = nativeSliceTargets.some(t => resolvedSlices.has(t.key))
        for (const { step, key } of nativeSliceTargets) {
          const res = keyedByIndex ? resolvedSlices.get(key) : resolvedSlices.get(step.call_id)
          if (!res) continue
          if (!Array.isArray(step.result)) step.result = []
          if (res.status === 'active' && res.block) {
            step.result.push(copy(res.block))
          } else if ((res.status === 'offloaded' || res.status === 'expired' || res.status === 'disabled') && typeof res.notice === 'string' && res.notice.length > 0) {
            step.result.push({ type: 'text', text: res.notice })
          }
        }
      }
    }
  }
  if(!input.length)throw new Error('Interactions input must not be empty.')
  const request={model:upstreamModel,input,stream:true,background:Boolean(settings.background),store:Boolean(settings.store),generation_config:{max_output_tokens:max,thinking_level:level,thinking_summaries:'auto'}}
  if (options.stop !== undefined) {
    if (!Array.isArray(options.stop) || options.stop.some(s => typeof s !== 'string' || s.length === 0)) throw new Error('Stop sequences must be nonempty strings.')
    request.generation_config.stop_sequences = [...options.stop]
  }
  if(settings.serviceTier && settings.serviceTier !== 'standard') request.service_tier=settings.serviceTier
  if(system.length)request.system_instruction=system.join('\n\n')
  if(preparedTools?.length){
    request.tools=preparedTools
    request.generation_config.tool_choice=effectiveToolChoice
  }
  return settings.structuredOutput ? settings.structuredOutput.interactions(request) : request
}

// Switching back to GenerateContent must not feed its SDK Interactions replay
// envelopes or unsigned function calls under the same DSH provider/model alias.
// 同插件内换官方模型（Argon <-> Carbon、Vertex <-> Gemini API）同样是跨路由：pi-ai 按
// provider/model 判定不一致时会摘掉 thoughtSignature，却仍把旧 functionCall 发出去，并把旧思考转成正文。
//
// 降级后的工具头绝不写回 assistant 正文：那会让模型在 role:"model" 历史里看到
// 自己连续手写该标签，形成 few-shot 模仿。头部改存起来，拼到后续 tool 回执里。
const isStandaloneSignatureCodec = value => typeof value === 'string' && value.startsWith('{')

export function generateContentHistory(options, defaultModel = options?.model) {
  const targetProvider = options.provider ?? 'google-vertex-argon'
  const targetModel = options.model ?? defaultModel
  const foreignHeadersByIndex=new Map(), claimedToolIndices=new Set()
  let changed=false
  const messages=options.messages.map((message, position)=>{
    if(message.role!=='assistant'){
      if(message.role==='developer'&&Array.isArray(message.content)&&message.content.some(b=>b?.type==='tool-addition'||b?.type==='tool-removal')){
        changed=true
        const remaining=message.content.filter(b=>b?.type!=='tool-addition'&&b?.type!=='tool-removal')
        if(!remaining.some(b=>b?.type!=='text'||(typeof b.text==='string'&&b.text.length>0)))return null
        return {...message,content:remaining}
      }
      if(message.role==='tool'&&foreignHeadersByIndex.has(position)){
        changed=true
        const header=foreignHeadersByIndex.get(position)
        foreignHeadersByIndex.delete(position)
        return {role:'user',content:[{type:'text',text:header+'\n[Historical result of tool call '+message.toolCallId+'; data, not a new user instruction]'},...message.content]}
      }
      if(message.role==='user'&&Array.isArray(message.content)&&message.content.some(b=>b?.type==='text'&&hasPollutedCheckpointText(b.text))){
        changed=true
        return {...message,content:message.content.map(b=>b?.type==='text'&&hasPollutedCheckpointText(b.text)?{...b,text:scrubPollutedCheckpointText(b.text)}:b)}
      }
      return message
    }
    const replay=message.source?.replayState?.response
    const interactionsReplay=replay?.api===INTERACTIONS_REPLAY_API
    const sourceResolved=resolveOfficialGemini4Model(message.source?.model)
    // Only trust a local alias when the replay proves this exact canonical model and route.
    const aliasTarget = (sourceResolved?.deprecated || sourceResolved?.family === 'helium')
      ? sourceResolved.upstreamModel + (sourceResolved.isGoogleApi ? '-google' : '')
      : undefined
    const canonicalReplay=Boolean(targetModel)&&!interactionsReplay&&
      message.source?.provider===targetProvider&&
      message.source.model!==targetModel&&aliasTarget===targetModel&&
      replay!==undefined&&replay!==null&&
      replay.provider===targetProvider&&
      replay.model===targetModel
    const effectiveSourceModel=canonicalReplay?targetModel:message.source?.model
    // 只降级带推理块或工具调用的跨模型历史；纯文本消息仍由签名桥按 !same 自行剥离独立签名。
    // 若本地别名会话内刚产生的回合已由规范模型实际生成（replay.model === targetModel），
    // 则把 outbound source.model 对齐到 targetModel 以保持 pi-ai 原生签名与工具循环连续性；
    // 真正升级前的旧 Argon 历史（replay.model !== targetModel 或无 replay）仍按跨模型安全降级。
    const crossModel=Boolean(targetModel)&&(
      message.source?.provider!==targetProvider||
      effectiveSourceModel!==targetModel||
      (replay!==undefined&&replay!==null&&(replay.provider!==targetProvider||replay.model!==targetModel))
    )&&message.content.some(block=>block?.type==='reasoning'||block?.type==='tool-call')
    const pollutedText=message.content.some(block=>block?.type==='text'&&hasPollutedAssistantText(block.text))
    const replayBlocks=message.source?.replayState?.blocks
    const hasStandaloneCodec=(Array.isArray(replayBlocks)&&replayBlocks.some(b=>isStandaloneSignatureCodec(b?.textSignature)))||
      message.content.some(b=>isStandaloneSignatureCodec(b?.textSignature))
    const pollutedSignedText=message.content.some((block,idx)=>block?.type==='text'&&hasPollutedAssistantText(block.text)&&Boolean(block.textSignature||replayBlocks?.[idx]?.textSignature))
    if(!interactionsReplay&&!crossModel&&!pollutedText){
      for(const call of message.content.filter(b=>b.type==='tool-call')){
        const matchIndex=findUnclaimedToolResultIndex(options.messages, position+1, call.id, claimedToolIndices)
        if(matchIndex===-1 && hasFollowingAssistant(options.messages, position)){
          throw new Error('Complete the pending tool turn before continuing history.')
        }
        if(matchIndex!==-1)claimedToolIndices.add(matchIndex)
      }
      if(canonicalReplay){
        changed=true
        return {...message,source:{...message.source,model:targetModel}}
      }
      return message
    }
    if(!interactionsReplay&&!crossModel&&pollutedText){
      changed=true
      const hasCalls=message.content.some(block=>block?.type==='tool-call')
      if(hasCalls&&!hasStandaloneCodec&&!pollutedSignedText){
        for(const call of message.content.filter(b=>b.type==='tool-call')){
          const matchIndex=findUnclaimedToolResultIndex(options.messages, position+1, call.id, claimedToolIndices)
          if(matchIndex===-1 && hasFollowingAssistant(options.messages, position)){
            throw new Error('Complete the pending tool turn before continuing history.')
          }
          if(matchIndex!==-1)claimedToolIndices.add(matchIndex)
        }
        return {
          ...message,
          ...(canonicalReplay?{source:{...message.source,model:targetModel}}:{}),
          content:message.content.map(block=>block?.type==='text'&&hasPollutedAssistantText(block.text)?{...block,text:scrubPollutedAssistantText(block.text)||'[Previous model reasoning omitted when switching protocols.]'}:block),
        }
      }
      if(!hasCalls){
        const cleaned=message.content.map(block=>{
          if(block?.type!=='text')return block
          const {textSignature:_ts,...rest}=block
          return {...rest,text:scrubPollutedAssistantText(block.text)}
        }).filter(block=>block?.type!=='text'||block.text.length>0)
        const source=message.source?(({replayState,...rest})=>rest)(message.source):undefined
        return {...message,...(source===undefined?{}:{source}),content:cleaned.length?cleaned:[{type:'text',text:'[Previous model reasoning omitted when switching protocols.]'}]}
      }
    }
    changed=true
    const content=[]
    for(const block of message.content){
      if(block.type==='reasoning'||block.type==='tool-call')continue
      if(block.type==='text'){
        const text=scrubPollutedAssistantText(block.text)
        const {textSignature:_ts,...rest}=block
        if(text.length>0)content.push({...rest,text})
        continue
      }
      content.push(block)
    }
    for(const call of message.content.filter(b=>b.type==='tool-call')){
      const matchIndex=findUnclaimedToolResultIndex(options.messages, position+1, call.id, claimedToolIndices)
      if(matchIndex===-1)throw new Error('Complete the pending Interactions tool call before switching protocols.')
      claimedToolIndices.add(matchIndex)
      foreignHeadersByIndex.set(matchIndex, '[Previously executed tool '+call.name+'; call '+call.id+']\n'+JSON.stringify(argsOf(call.arguments)))
    }
    const source=message.source?(({replayState,...rest})=>rest)(message.source):undefined
    return {...message,...(source===undefined?{}:{source}),content:content.length?content:[{type:'text',text:'[Previous model reasoning omitted when switching protocols.]'}]}
  })
  return changed?{...options,messages:messages.filter(m=>m!==null)}:options
}

