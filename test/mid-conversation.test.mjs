import assert from 'node:assert/strict'
import { test as nodeTest } from 'node:test'
import { readFileSync } from 'node:fs'
import {
  createArgonAdapter,
  PROVIDER,
  MODEL,
  GOOGLE_API_MODEL,
  CARBON_MODEL,
  GOOGLE_API_CARBON_MODEL,
  HYDROGEN_MODEL,
  GOOGLE_API_HYDROGEN_MODEL,
  NEON_MODEL,
  GOOGLE_API_NEON_MODEL,
  supportsInteractionsToolRetrieval,
  TOOL_RETRIEVAL_MODES,
} from '../adapter.js'
import * as interactionsInput from '../interactions-input.js'
import { streamInteractions } from '../interactions.js'
import { shared } from '../runtime.js'

const {
  buildInteractionRequest,
  generateContentHistory,
  downgradeToolChoiceToAuto,
  contentHash,
  historyHash,
  INTERACTIONS_REPLAY_API,
} = interactionsInput

const { Context } = await shared('@deepseek-ai/cordis')
const { default: LlmRuntime } = await shared('@deepseek-ai/dsh-llm')

const ctx = {
  get: k => k === 'launchEnvironment'
    ? { get: n => ['GOOGLE_API_KEY', 'GOOGLE_CLOUD_API_KEY'].includes(n) ? { value: 'fixture-key' } : undefined }
    : undefined,
}

const allRoutes = {
  hasVertex: true,
  hasGoogle: true,
  hasVertexArgon: true,
  hasGoogleArgon: true,
  hasVertexCarbon: true,
  hasGoogleCarbon: true,
  hasVertexHydrogen: true,
  hasGoogleHydrogen: true,
  hasVertexNeon: true,
  hasGoogleNeon: true,
}

const baseCfg = (extra = {}) => ({
  maxTokens: 65536,
  reasoning: 'medium',
  longDecode: true,
  googleProtocol: 'interactions',
  vertexProtocol: 'interactions',
  interactionsToolRetrieval: 'explicit',
  routes: allRoutes,
  ...extra,
})

const hostFetch = globalThis.fetch
const test = (name, fn) => nodeTest(name, async (...args) => {
  try { return await fn(...args) }
  finally { globalThis.fetch = hostFetch }
})

const TOOL = (name, extra = {}) => ({
  name,
  description: name + ' description',
  parameters: { type: 'object', properties: {} },
  ...extra,
})
const user = (text, id) => ({ ...(id ? { id } : {}), role: 'user', content: [{ type: 'text', text }] })
const asst = (text, id) => ({
  ...(id ? { id } : {}),
  role: 'assistant',
  content: [{ type: 'text', text }],
  source: { provider: PROVIDER, model: GOOGLE_API_MODEL },
})
const sys = (text, id) => ({ ...(id ? { id } : {}), role: 'system', content: [{ type: 'text', text }] })
const dev = (id, content) => ({ id, role: 'developer', content })
const toolResult = (callId, text = 'ok', isError = false) => ({
  role: 'tool',
  toolCallId: callId,
  isError,
  content: [{ type: 'text', text }],
})

const sse = events => new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
  headers: { 'Content-Type': 'text/event-stream' },
})
const collect = async stream => {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

const OK_EVENTS = [
  { event_type: 'interaction.created', event_id: 'e1', interaction: { id: 'r1', status: 'in_progress' } },
  { event_type: 'step.start', event_id: 'e2', index: 0, step: { type: 'model_output' } },
  { event_type: 'step.delta', event_id: 'e3', index: 0, delta: { type: 'text', text: 'ok' } },
  { event_type: 'step.stop', event_id: 'e4', index: 0 },
  { event_type: 'interaction.completed', event_id: 'e5', interaction: { id: 'r1', status: 'completed' } },
]

function captureFetch() {
  const wire = []
  globalThis.fetch = async (input, init) => {
    wire.push({ url: String(typeof input === 'string' ? input : (input?.url ?? input)), body: JSON.parse(init.body) })
    return sse(OK_EVENTS)
  }
  return wire
}

async function withRuntime(cfg, fn) {
  const runtimeCtx = new Context()
  await runtimeCtx.plugin(LlmRuntime)
  const originalGet = runtimeCtx.get.bind(runtimeCtx)
  runtimeCtx.get = key => key === 'launchEnvironment'
    ? { get: n => ['GOOGLE_API_KEY', 'GOOGLE_CLOUD_API_KEY'].includes(n) ? { value: 'fixture-key' } : undefined }
    : originalGet(key)
  const unregister = runtimeCtx.llm.registerAdapter([PROVIDER], createArgonAdapter(runtimeCtx, cfg))
  try {
    return await fn(runtimeCtx)
  } finally {
    unregister()
    await runtimeCtx.fiber.dispose()
  }
}

const topLevelNames = req => (req.tools ?? []).filter(t => t.type === 'function').map(t => t.name)
const systemInputs = req => req.input.filter(s => s.type === 'system_input')
const addedNames = step => (step.added_tools ?? []).map(t => t.name)
const removedNames = step => (step.removed_tools ?? []).map(t => t.name)
const inputTypes = req => req.input.map(s => s.type)

function assertNoDanglingSystemInput(req, label) {
  assert.notEqual(req.input.at(-1)?.type, 'system_input', label + ': request must never end with a dangling system_input')
  for (let i = 0; i < req.input.length; i++) {
    if (req.input[i].type !== 'system_input') continue
    assert.equal(req.input[i + 1]?.type, 'user_input', label + ': every system_input must sit directly before a user_input (index ' + i + ')')
  }
}

function midConvoSupported(args) {
  assert.equal(typeof interactionsInput.supportsInteractionsMidConvoUpdate, 'function', 'interactions-input.js must export supportsInteractionsMidConvoUpdate')
  return interactionsInput.supportsInteractionsMidConvoUpdate(args)
}

function nativeToolAssistant(prefixMessages, callId, name, args) {
  const content = [{ type: 'tool-call', id: callId, name, arguments: args }]
  return {
    role: 'assistant',
    content,
    source: {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      route: 'google-generative-ai',
      replayState: {
        response: {
          api: INTERACTIONS_REPLAY_API,
          provider: PROVIDER,
          model: GOOGLE_API_MODEL,
          route: 'google-generative-ai',
          contentHash: contentHash(content),
          historyHash: historyHash(prefixMessages),
          steps: [{ type: 'function_call', id: callId, name, arguments: args }],
        },
      },
    },
  }
}

test('gate matrix: four Gemini API models (models/ prefix, case) declare in-history; Vertex/GC/v1 never do', () => {
  const modelVariants = [
    GOOGLE_API_MODEL,
    GOOGLE_API_CARBON_MODEL,
    GOOGLE_API_HYDROGEN_MODEL,
    GOOGLE_API_NEON_MODEL,
    'models/gemini-4-argon-google',
    'models/gemini-4-carbon-google',
    'models/GEMINI-4-HYDROGEN-GOOGLE',
    'models/GEMINI-4-NEON-GOOGLE',
  ]
  for (const model of modelVariants) {
    for (const apiVersion of [undefined, 'v1beta', 'V1BETA']) {
      assert.equal(
        midConvoSupported({ model, route: 'google-generative-ai', protocol: 'interactions', apiVersion }),
        true,
        model + ' / ' + String(apiVersion) + ' must support native mid-conversation updates',
      )
    }
    assert.equal(midConvoSupported({ model, route: 'google-generative-ai', protocol: 'interactions', apiVersion: 'v1' }), false)
    assert.equal(midConvoSupported({ model, route: 'google-generative-ai', protocol: 'generate-content' }), false)
    assert.equal(midConvoSupported({ model, route: 'google-vertex', protocol: 'interactions' }), false)
    assert.equal(midConvoSupported({ model, route: 'google-generative-ai', protocol: undefined }), false)
  }
  for (const model of ['gemini-4-plutonium', 'gemini-4-plutonium-google', 'gemini-4-argon-preview']) {
    assert.equal(midConvoSupported({ model, route: 'google-generative-ai', protocol: 'interactions' }), false, model + ' is not an official Gemini 4 model')
  }
  // Vertex model IDs are still resolvable on the Gemini API route (host-level aliasing), matching the legacy matrix.
  assert.equal(midConvoSupported({ model: MODEL, route: 'google-generative-ai', protocol: 'interactions' }), true)
  assert.equal(midConvoSupported({}), false)
  assert.deepEqual([...TOOL_RETRIEVAL_MODES], ['off', 'explicit', 'auto'])
  assert.equal(supportsInteractionsToolRetrieval({ model: GOOGLE_API_MODEL, route: 'google-generative-ai', protocol: 'interactions', mode: 'off' }), false)
})

test('adapter getProfiles/resolveModel/prepareCall declare both in-history fields, keep them on off, and invalidate cache on every gate input', async () => {
  const cfg = baseCfg({ interactionsToolRetrieval: 'explicit' })
  const adapter = createArgonAdapter(ctx, () => cfg)
  const check = async (model, expected, label = '', expectInProfiles = true) => {
    const resolved = await adapter.resolveModel(PROVIDER, model)
    const prepared = await adapter.prepareCall(PROVIDER, model)
    const profileModel = adapter.inner.current().profiles.get(PROVIDER).piProvider.getModels().find(m => m.id === model)
    if (expectInProfiles) {
      assert.ok(profileModel, 'getProfiles must expose ' + model)
    } else {
      assert.equal(profileModel, undefined, 'getProfiles must exclude deprecated ' + model)
    }
    const surfaces = [
      ['resolveModel', resolved],
      ['prepareCall', prepared.model],
      ...(expectInProfiles ? [['getProfiles', profileModel]] : []),
    ]
    for (const [surface, value] of surfaces) {
      if (expected) {
        assert.equal(value.systemPromptUpdate, 'in-history', label + ' ' + surface + ' ' + model + ' systemPromptUpdate')
        assert.equal(value.toolUpdate, 'in-history', label + ' ' + surface + ' ' + model + ' toolUpdate')
      } else {
        assert.equal(value.systemPromptUpdate, undefined, label + ' ' + surface + ' ' + model + ' systemPromptUpdate must stay undefined')
        assert.equal(value.toolUpdate, undefined, label + ' ' + surface + ' ' + model + ' toolUpdate must stay undefined')
      }
    }
  }

  for (const model of [GOOGLE_API_CARBON_MODEL, GOOGLE_API_HYDROGEN_MODEL, GOOGLE_API_NEON_MODEL]) {
    await check(model, true, 'explicit', true)
  }
  await check(GOOGLE_API_MODEL, true, 'explicit-legacy', false)
  for (const model of [CARBON_MODEL, HYDROGEN_MODEL, NEON_MODEL]) {
    await check(model, false, 'vertex', true)
  }
  await check(MODEL, false, 'vertex-legacy', false)

  // off only disables server tool_search; the native mid-conversation capability stays declared.
  cfg.interactionsToolRetrieval = 'off'
  for (const model of [GOOGLE_API_CARBON_MODEL, GOOGLE_API_HYDROGEN_MODEL, GOOGLE_API_NEON_MODEL]) {
    await check(model, true, 'off', true)
  }
  await check(GOOGLE_API_MODEL, true, 'off-legacy', false)
  for (const model of [CARBON_MODEL, NEON_MODEL]) {
    await check(model, false, 'off-vertex', true)
  }
  await check(MODEL, false, 'off-vertex-legacy', false)

  cfg.interactionsToolRetrieval = 'explicit'
  cfg.googleProtocol = 'generate-content'
  for (const model of [GOOGLE_API_CARBON_MODEL, GOOGLE_API_NEON_MODEL]) {
    await check(model, false, 'generate-content', true)
  }
  await check(GOOGLE_API_MODEL, false, 'generate-content-legacy', false)

  cfg.googleProtocol = 'interactions'
  cfg.routes = { ...allRoutes, googleBaseUrl: 'https://generativelanguage.googleapis.com/v1/interactions' }
  for (const model of [GOOGLE_API_CARBON_MODEL, GOOGLE_API_NEON_MODEL]) {
    await check(model, false, 'explicit-v1-price', true)
  }
  await check(GOOGLE_API_MODEL, false, 'explicit-v1-price-legacy', false)
  cfg.routes = allRoutes
  await check(GOOGLE_API_CARBON_MODEL, true, 'restored', true)
  await check(GOOGLE_API_MODEL, true, 'restored-legacy', false)
})

test('off mode keeps system_input but emits zero tool_search, defer_loading and short_description', async () => {
  const tools = [
    TOOL('bash'),
    TOOL('argon_inspect', { deferLoading: true, shortDescription: 'Inspect Argon diagnostics' }),
    TOOL('mcp__added'),
  ]
  const messages = [
    user('hello'),
    dev('dev-1', [{ type: 'text', text: 'off note' }, { type: 'tool-addition', toolName: 'mcp__added' }]),
    user('next'),
  ]
  const req = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages, tools },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'off' },
  )
  assert.equal((req.tools ?? []).some(t => t.type === 'tool_search'), false)
  for (const tool of req.tools) {
    assert.equal('defer_loading' in tool, false, 'off mode must strip defer_loading from ' + tool.name)
    assert.equal('short_description' in tool, false, 'off mode must strip short_description from ' + tool.name)
  }
  const steps = systemInputs(req)
  assert.equal(steps.length, 1)
  assert.deepEqual(steps[0].content, [{ type: 'text', text: 'off note' }])
  assert.deepEqual(addedNames(steps[0]), ['mcp__added'])
  assert.equal('defer_loading' in steps[0].added_tools[0], false)
  assert.equal('short_description' in steps[0].added_tools[0], false)
  assert.equal(req.system_instruction, undefined)
})

test('first-turn system/developer stay in system_instruction; adjacent mid-conversation system/developer merge into exactly one system_input', async () => {
  const messages = [
    sys('Top system.', 'sys-top'),
    dev('dev-top', [{ type: 'text', text: 'Top developer.' }]),
    user('Hello'),
    dev('dev-a', [{ type: 'text', text: 'Mid A' }]),
    sys('Mid B', 'sys-b'),
    user('Next'),
  ]
  const req = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages, tools: [TOOL('bash')] },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.equal(req.system_instruction, 'Top system.\n\nTop developer.')
  assert.deepEqual(inputTypes(req), ['user_input', 'system_input', 'user_input'])
  assert.deepEqual(req.input[1].content, [{ type: 'text', text: 'Mid A\n\nMid B' }])
  assert.deepEqual(req.input[2].content, [{ type: 'text', text: 'Next' }])
  assertNoDanglingSystemInput(req, 'P1/P2 merge')
})

test('P4: agent-loop appends dev2 after user2; it must merge into one system_input directly before user2', async () => {
  const bash = TOOL('bash')
  const inspect = TOOL('argon_inspect', { deferLoading: true })
  const lateTool = TOOL('mcp__late')
  const toolHistory = { tools: [bash, inspect], updates: [{ messageId: 'dev-2', additions: [lateTool] }] }
  const messages = [
    sys('Base system.', 'sys-0'),
    user('first'),
    asst('first answer'),
    sys('Round two system.', 'sys-2'),
    user('second'),
    dev('dev-2', [{ type: 'text', text: 'Late tool note.' }, { type: 'tool-addition', toolName: 'mcp__late' }]),
  ]
  const wire = captureFetch()
  await withRuntime(baseCfg(), async runtimeCtx => {
    const prepared = await runtimeCtx.llm.prepareCall({ provider: PROVIDER, model: GOOGLE_API_MODEL })
    assert.equal(prepared.toolUpdate, 'in-history')
    assert.equal(prepared.systemPromptUpdate, 'in-history')
    const out = await collect(prepared.stream({
      ...prepared.config,
      system: 'Host system.',
      messages,
      tools: [bash, inspect, lateTool],
      toolHistory,
    }))
    assert.equal(out.at(-1).reason.kind, 'stop')
  })
  const body = wire.at(-1).body
  assert.deepEqual(inputTypes(body), ['user_input', 'model_output', 'system_input', 'user_input'])
  const step = body.input[2]
  assert.deepEqual(step.content, [{ type: 'text', text: 'Round two system.\n\nLate tool note.' }])
  assert.deepEqual(addedNames(step), ['mcp__late'])
  assert.deepEqual(removedNames(step), [])
  assert.equal(topLevelNames(body).includes('mcp__late'), false)
  assert.equal(body.system_instruction, 'Host system.\n\nBase system.')
  assertNoDanglingSystemInput(body, 'P4')
})

test('top-level baseline keeps removed tools; mid-session additions never leak into top-level tools (zero overlap)', async () => {
  const bash = TOOL('bash')
  const inspect = TOOL('argon_inspect', { deferLoading: true })
  const midAdd = TOOL('mcp__mid_add')
  const toolHistory = {
    tools: [bash, inspect],
    updates: [
      { messageId: 'dev-2', additions: [midAdd] },
      { messageId: 'dev-3', additions: [] },
    ],
  }
  const messages = [
    user('first'),
    dev('dev-2', [{ type: 'tool-addition', toolName: 'mcp__mid_add' }]),
    user('second'),
    asst('ok'),
    user('third'),
    dev('dev-3', [{ type: 'tool-removal', toolName: 'bash' }]),
  ]
  const wire = captureFetch()
  await withRuntime(baseCfg(), async runtimeCtx => {
    const prepared = await runtimeCtx.llm.prepareCall({ provider: PROVIDER, model: GOOGLE_API_MODEL })
    const out = await collect(prepared.stream({
      ...prepared.config,
      system: 'S',
      messages,
      tools: [bash, inspect, midAdd],
      toolHistory,
    }))
    assert.equal(out.at(-1).reason.kind, 'stop')
  })
  const body = wire.at(-1).body
  const topNames = topLevelNames(body)
  assert.ok(topNames.includes('bash'), 'removed baseline tool must stay in top-level tools (red line 3)')
  assert.ok(topNames.includes('argon_inspect'), 'deferred baseline tool must stay in top-level tools')
  assert.equal(topNames.includes('mcp__mid_add'), false, 'mid-session addition must not leak into top-level tools (red line 2)')

  const steps = systemInputs(body)
  const added = steps.flatMap(step => addedNames(step))
  const removed = steps.flatMap(step => removedNames(step))
  assert.deepEqual(added, ['mcp__mid_add'])
  assert.deepEqual(removed, ['bash'])
  for (const name of added) assert.equal(topNames.includes(name), false, 'red line 2: ' + name + ' must never be both top-level and added_tools')
  assert.deepEqual(inputTypes(body), ['user_input', 'system_input', 'user_input', 'model_output', 'system_input', 'user_input'])
  assert.equal('defer_loading' in steps[0].added_tools[0], false, 'explicit mode must not falsely mark a plain mid-session tool as deferred')
  assert.equal('content' in steps[1], false, 'pure tool-removal system_input must omit content')
  assert.deepEqual(steps[1].removed_tools, [{ type: 'function', name: 'bash' }])

  // Layer 2: same behaviour without options.toolHistory (direct buildInteractionRequest call).
  const projectedTools = [bash, { ...inspect, deferLoading: true }, { ...midAdd, deferLoading: true }]
  const direct = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages, tools: projectedTools },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  const directTop = topLevelNames(direct)
  assert.ok(directTop.includes('bash'))
  assert.ok(directTop.includes('argon_inspect'))
  assert.equal(directTop.includes('mcp__mid_add'), false)
  const directSteps = systemInputs(direct)
  assert.deepEqual(directSteps.flatMap(step => addedNames(step)), ['mcp__mid_add'])
  assert.deepEqual(directSteps.flatMap(step => removedNames(step)), ['bash'])
  assert.deepEqual(inputTypes(direct), ['user_input', 'system_input', 'user_input', 'model_output', 'system_input', 'user_input'])
})

test('same-window removal then addition replaces in place; removed_tools are {type,name} objects; pure tool changes omit content', async () => {
  const newX = TOOL('x_tool', { description: 'new description' })
  const other = TOOL('other_tool')
  const messages = [
    user('hi'),
    dev('dev-1', [
      { type: 'tool-removal', toolName: 'x_tool' },
      { type: 'tool-removal', toolName: 'x_tool' },
      { type: 'tool-addition', toolName: 'x_tool' },
    ]),
    user('go'),
  ]
  const req = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages, tools: [newX, other] },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.deepEqual(inputTypes(req), ['user_input', 'system_input', 'user_input'])
  const step = systemInputs(req)[0]
  assert.equal('content' in step, false)
  assert.deepEqual(step.removed_tools, [{ type: 'function', name: 'x_tool' }])
  assert.equal(step.added_tools.length, 1)
  assert.equal(step.added_tools[0].name, 'x_tool')
  assert.equal(step.added_tools[0].description, 'new description')
  assert.deepEqual(newX.parameters, step.added_tools[0].parameters)

  // Duplicate additions and removals of inactive tools are filtered; add-then-remove cancels out.
  const messages2 = [
    user('hi'),
    dev('dev-1', [
      { type: 'tool-addition', toolName: 'y_tool' },
      { type: 'tool-addition', toolName: 'y_tool' },
      { type: 'tool-removal', toolName: 'never_active' },
      { type: 'tool-addition', toolName: 'z_tool' },
      { type: 'tool-removal', toolName: 'z_tool' },
    ]),
    user('go'),
  ]
  const tools2 = [newX, other, TOOL('y_tool'), TOOL('z_tool')]
  const req2 = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: messages2, tools: tools2 },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  const step2 = systemInputs(req2)[0]
  assert.deepEqual(addedNames(step2), ['y_tool'])
  assert.equal(step2.removed_tools, undefined)
  assert.equal('content' in step2, false)
  assert.equal(topLevelNames(req2).includes('y_tool'), false)
  assert.equal(topLevelNames(req2).includes('z_tool'), false)
  assertNoDanglingSystemInput(req2, 'cancel-out')
})

test('tool_search + defer_loading coexist with system_input/added_tools/removed_tools across explicit/auto/off', async () => {
  // 1) explicit baseline deferred tool only
  const explicit = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user('hi')],
      tools: [TOOL('bash'), TOOL('argon_inspect', { deferLoading: true, shortDescription: 'Inspect Argon diagnostics' })],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.deepEqual(explicit.tools[0], { type: 'tool_search' })
  const explicitMap = Object.fromEntries(explicit.tools.filter(t => t.type === 'function').map(t => [t.name, t]))
  assert.equal(explicitMap.argon_inspect.defer_loading, true)
  assert.equal(explicitMap.argon_inspect.short_description, 'Inspect Argon diagnostics')
  assert.deepEqual(inputTypes(explicit), ['user_input'])

  // 2) baseline has no deferred tool; only a mid-session added deferred tool still injects tool_search
  const addedDeferred = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [
        user('hi'),
        dev('dev-1', [{ type: 'tool-addition', toolName: 'mcp__ext' }]),
        user('go'),
      ],
      tools: [TOOL('bash'), TOOL('mcp__ext', { deferLoading: true, shortDescription: 'External tool' })],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.deepEqual(addedDeferred.tools[0], { type: 'tool_search' })
  assert.equal(topLevelNames(addedDeferred).includes('mcp__ext'), false)
  const addedStep = systemInputs(addedDeferred)[0]
  assert.deepEqual(addedNames(addedStep), ['mcp__ext'])
  assert.equal(addedStep.added_tools[0].defer_loading, true)
  assert.equal(addedStep.added_tools[0].short_description, 'External tool')

  // 3) auto mode: long-tail baseline tools and mid-session additions both defer; system_input carries the state change
  const auto = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [
        user('hi'),
        dev('dev-1', [
          { type: 'tool-removal', toolName: 'bash' },
          { type: 'tool-addition', toolName: 'mcp__ext' },
        ]),
        user('go'),
      ],
      tools: [TOOL('bash'), TOOL('argon_inspect'), TOOL('mcp__ext')],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'auto' },
  )
  assert.deepEqual(auto.tools[0], { type: 'tool_search' })
  const autoMap = Object.fromEntries(auto.tools.filter(t => t.type === 'function').map(t => [t.name, t]))
  assert.equal(autoMap.bash.defer_loading, undefined)
  assert.equal(autoMap.argon_inspect.defer_loading, true)
  assert.equal(autoMap.mcp__ext, undefined)
  const autoStep = systemInputs(auto)[0]
  assert.deepEqual(removedNames(autoStep), ['bash'])
  assert.deepEqual(addedNames(autoStep), ['mcp__ext'])
  assert.equal(autoStep.added_tools[0].defer_loading, true)
  assert.equal('defer_loading' in autoStep.added_tools[0], true)
  assertNoDanglingSystemInput(auto, 'auto mode')
})

test('argon_slice_file hot toggle: off/on/off emits added_tools(defer_loading) then removed_tools; turn-1-on revoke keeps the baseline', async () => {
  const bash = TOOL('bash')
  const inspect = TOOL('argon_inspect', { deferLoading: true })
  const sliceTool = TOOL('argon_slice_file', {
    description: 'Slice a local file for Gemini Files API',
    deferLoading: true,
    shortDescription: 'Slice a local file',
  })

  // Path A: default off -> on -> off across turns (real host projection)
  const toolHistoryA = {
    tools: [bash, inspect],
    updates: [
      { messageId: 'dev-on', additions: [sliceTool] },
      { messageId: 'dev-off', additions: [] },
    ],
  }
  const messagesA = [
    user('first'),
    dev('dev-on', [{ type: 'tool-addition', toolName: 'argon_slice_file' }]),
    user('second'),
    asst('ok'),
    user('third'),
    dev('dev-off', [{ type: 'tool-removal', toolName: 'argon_slice_file' }]),
  ]
  const wireA = captureFetch()
  await withRuntime(baseCfg(), async runtimeCtx => {
    const prepared = await runtimeCtx.llm.prepareCall({ provider: PROVIDER, model: GOOGLE_API_MODEL })
    const out = await collect(prepared.stream({
      ...prepared.config,
      system: 'S',
      messages: messagesA,
      tools: [bash, inspect, sliceTool],
      toolHistory: toolHistoryA,
    }))
    assert.equal(out.at(-1).reason.kind, 'stop')
  })
  const bodyA = wireA.at(-1).body
  assert.equal(topLevelNames(bodyA).includes('argon_slice_file'), false)
  const stepsA = systemInputs(bodyA)
  assert.deepEqual(stepsA[0].added_tools.map(t => t.name), ['argon_slice_file'])
  assert.equal(stepsA[0].added_tools[0].defer_loading, true)
  assert.equal(stepsA[0].added_tools[0].short_description, 'Slice a local file')
  assert.deepEqual(stepsA[1].removed_tools, [{ type: 'function', name: 'argon_slice_file' }])
  assert.deepEqual(inputTypes(bodyA), ['user_input', 'system_input', 'user_input', 'model_output', 'system_input', 'user_input'])

  // Path B: registered from turn 1, then revoked. The host filters the removal for a turn-1 deferred tool;
  // the baseline must stay in top-level tools (red line 3) and no bogus removed_tools may be emitted.
  const toolHistoryB = {
    tools: [bash, inspect, sliceTool],
    updates: [{ messageId: 'dev-off', additions: [] }],
  }
  const messagesB = [
    user('first'),
    dev('dev-off', [{ type: 'tool-removal', toolName: 'argon_slice_file' }]),
    user('second'),
  ]
  const wireB = captureFetch()
  await withRuntime(baseCfg(), async runtimeCtx => {
    const prepared = await runtimeCtx.llm.prepareCall({ provider: PROVIDER, model: GOOGLE_API_MODEL })
    const out = await collect(prepared.stream({
      ...prepared.config,
      system: 'S',
      messages: messagesB,
      tools: [bash, inspect, sliceTool],
      toolHistory: toolHistoryB,
    }))
    assert.equal(out.at(-1).reason.kind, 'stop')
  })
  const bodyB = wireB.at(-1).body
  assert.ok(topLevelNames(bodyB).includes('argon_slice_file'), 'turn-1 baseline tool must stay in top-level tools')
  assert.equal(systemInputs(bodyB).some(step => removedNames(step).includes('argon_slice_file')), false)

  // After revoke, historical slice function_results stop injecting remote URI blocks and degrade to a disabled notice.
  const user1 = user('slice it')
  const sliceCall = nativeToolAssistant([user1], 'fc-slice', 'argon_slice_file', { path: 'a.bin' })
  const sliceMessages = [
    user1,
    sliceCall,
    toolResult('fc-slice', JSON.stringify({ ok: true, sliceId: 's1' })),
    user('continue'),
  ]
  let resolvedEntries = []
  const sliceReq = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: sliceMessages, tools: [bash, inspect] },
    {
      route: 'google-generative-ai',
      interactionsToolRetrieval: 'off',
      resolveToolSlices: entries => {
        resolvedEntries = entries
        return new Map(entries.map(entry => [entry.key, { status: 'disabled', notice: '[File slice disabled after revoke]' }]))
      },
    },
  )
  assert.equal(resolvedEntries.length, 1)
  const sliceResult = sliceReq.input.find(step => step.type === 'function_result')
  assert.ok(sliceResult)
  assert.equal(JSON.stringify(sliceResult.result).includes('example.invalid'), false)
  assert.ok(JSON.stringify(sliceResult.result).includes('[File slice disabled after revoke]'))
})

test('tool-loop mid developer flushes chronologically before assistant; no system_input may follow function_result or end the request', async () => {
  const bash = TOOL('bash')
  const mid = TOOL('mcp__mid')
  const user1 = user('run')
  const call = nativeToolAssistant([user1], 'fc-1', 'bash', { cmd: 'ls' })
  const result = toolResult('fc-1', 'listing')
  const devMid = dev('dev-mid', [
    { type: 'text', text: 'Mid note' },
    { type: 'tool-addition', toolName: 'mcp__mid' },
  ])
  const asst2 = asst('done')
  const user2 = user('next')

  // Preceding step right after devMid arrived mid-loop: Step 5 promotes mcp__mid and emits <system-reminder>.
  const beforeAsst2 = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user1, call, result, devMid],
      tools: [bash, mid],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  // Next step after asst2 + user2 must keep the exact prefix & top-level tools (prefix monotonicity).
  const midLoop = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user1, call, result, devMid, asst2, user2],
      tools: [bash, mid],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.deepEqual(inputTypes(midLoop), [
    'user_input', 'function_call', 'function_result', 'user_input', 'model_output', 'user_input',
  ])
  assert.deepEqual(midLoop.tools, beforeAsst2.tools, 'top-level tools must stay identical across consecutive steps')
  assert.deepEqual(midLoop.input.slice(0, beforeAsst2.input.length), beforeAsst2.input, 'input prefix must stay byte-identical across consecutive steps')
  assert.equal(midLoop.input[2].type, 'function_result')
  assert.equal(midLoop.input[3].type, 'user_input')
  assert.ok(midLoop.input[3].content[0].text.includes('Mid note'))
  assert.ok(topLevelNames(midLoop).includes('mcp__mid'))
  assert.equal(systemInputs(midLoop).length, 0)
  assertNoDanglingSystemInput(midLoop, 'P3 mid loop')
  assertNoSystemInputInFunctionResultTurn(midLoop, 'P3 mid loop')

  // P3 promotion: a historical assistant immediately calling the freshly added tool keeps it promoted
  // and keeps the developer note anchored chronologically right before that assistant turn (never sliding to tail).
  const callT = nativeToolAssistant([user1, call, result, devMid], 'fc-2', 'mcp__mid', {})
  const resultT = toolResult('fc-2', 'ok')
  const promoted = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user1, call, result, devMid, callT, resultT, user('after')],
      tools: [bash, mid],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.ok(topLevelNames(promoted).includes('mcp__mid'), 'tool called mid-loop must be promoted into top-level tools')
  assert.equal(systemInputs(promoted).some(step => addedNames(step).includes('mcp__mid')), false)
  assert.equal(JSON.stringify(promoted).includes('[Tool availability update: tool-addition mcp__mid]'), false)
  assert.deepEqual(promoted.input.slice(0, beforeAsst2.input.length), beforeAsst2.input, 'reminder must remain anchored before callT instead of sliding to tail')
  assert.equal(JSON.stringify(promoted.input.at(-1)).includes('Mid note'), false, 'developer text must not slide past callT/resultT/user to the tail')
  assertNoDanglingSystemInput(promoted, 'P3 promotion')
  assertNoSystemInputInFunctionResultTurn(promoted, 'P3 promotion')

  // P5 absolute tail: no user after dev_tail. A brand-new tool is promoted into top-level tools,
  // removals stay in the baseline and are announced through a tail <system-reminder> user_input.
  const tailUser = user('run tail')
  const tailCall = nativeToolAssistant([tailUser], 'fc-tail', 'bash', { cmd: 'pwd' })
  const tailResult = toolResult('fc-tail', '/tmp')
  const tailDev = dev('dev-tail', [
    { type: 'text', text: 'Tail note' },
    { type: 'tool-addition', toolName: 'mcp__tail_new' },
    { type: 'tool-removal', toolName: 'bash' },
  ])
  const tail = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [tailUser, tailCall, tailResult, tailDev],
      tools: [bash, TOOL('mcp__tail_new')],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.equal(inputTypes(tail).includes('system_input'), false)
  assert.equal(tail.input.at(-1).type, 'user_input')
  const reminder = tail.input.at(-1).content[0].text
  assert.ok(reminder.startsWith('<system-reminder>'), 'tail fallback must use a user_input system-reminder')
  assert.ok(reminder.includes('Tail note'))
  assert.ok(reminder.includes('[Tool availability update: tool-removal bash]'))
  assert.ok(topLevelNames(tail).includes('bash'), 'removed baseline tool must stay top-level')
  assert.ok(topLevelNames(tail).includes('mcp__tail_new'), 'new tail tool must be promoted into top-level tools')
  assertNoDanglingSystemInput(tail, 'P5 tail')

  // Steered after function_result: pending activity must not become a dangling system_input right after function_result.
  const steerUser = user('run steer')
  const steerCall = nativeToolAssistant([steerUser], 'fc-steer', 'bash', { cmd: 'ls' })
  const steerResult = toolResult('fc-steer', 'ok')
  const steered = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [
        steerUser,
        steerCall,
        steerResult,
        dev('dev-mid', [{ type: 'text', text: 'Steer note' }, { type: 'tool-addition', toolName: 'mcp__steer' }]),
        user('steered'),
      ],
      tools: [bash, TOOL('mcp__steer')],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.equal(inputTypes(steered).includes('system_input'), false)
  const steerResultIndex = steered.input.findIndex(step => step.type === 'function_result')
  assert.equal(steered.input[steerResultIndex + 1].type, 'user_input')
  assertNoDanglingSystemInput(steered, 'P5 steered')

})

test('downgradeToolChoiceToAuto and degrade keep historical system_input while stripping only defer fields', () => {
  const body = {
    tools: [
      { type: 'tool_search' },
      { type: 'function', name: 'bash', description: 'b', parameters: {}, defer_loading: true, short_description: 'B' },
    ],
    input: [
      { type: 'user_input', content: [{ type: 'text', text: 'hi' }] },
      {
        type: 'system_input',
        content: [{ type: 'text', text: 'note' }],
        added_tools: [{ type: 'function', name: 'mcp__late', description: 'l', parameters: {}, defer_loading: true, short_description: 'L' }],
        removed_tools: [{ type: 'function', name: 'gone' }],
      },
      { type: 'user_input', content: [{ type: 'text', text: 'go' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'answer' }] },
    ],
    generation_config: { tool_choice: 'validated' },
  }
  const downgraded = downgradeToolChoiceToAuto(body)
  assert.equal(downgraded.generation_config.tool_choice, 'auto')
  assert.equal(downgraded.tools.some(tool => tool.type === 'tool_search'), false)
  assert.equal(downgraded.tools.some(tool => 'defer_loading' in tool || 'short_description' in tool), false)
  const step = downgraded.input.find(item => item.type === 'system_input')
  assert.ok(step)
  assert.deepEqual(step.content, [{ type: 'text', text: 'note' }])
  assert.deepEqual(step.removed_tools, [{ type: 'function', name: 'gone' }])
  assert.deepEqual(step.added_tools, [{ type: 'function', name: 'mcp__late', description: 'l', parameters: {} }])
  assert.deepEqual(inputTypes(downgraded), ['user_input', 'system_input', 'user_input', 'model_output'])

  // A top-level built only from tool_search is stripped entirely, but the legal system_input stays.
  const standalone = downgradeToolChoiceToAuto({
    tools: [{ type: 'tool_search' }],
    input: [
      { type: 'system_input', content: [{ type: 'text', text: 'keep' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'u' }] },
    ],
    generation_config: { tool_choice: 'validated' },
  })
  assert.equal(standalone.tools, undefined)
  assert.equal(standalone.generation_config.tool_choice, undefined)
  assert.deepEqual(standalone.input.map(item => item.type), ['system_input', 'user_input'])
})

test('store:true streaming replay of a system_input step is skipped without corrupting replayState', async () => {
  const events = [
    { event_type: 'interaction.created', event_id: 'si-1', interaction: { id: 'si-1', status: 'in_progress' } },
    {
      event_type: 'step.start',
      event_id: 'si-2',
      index: 0,
      step: {
        type: 'system_input',
        content: [{ type: 'text', text: 'replayed note' }],
        added_tools: [{ type: 'function', name: 'mcp__x', description: 'x', parameters: {} }],
      },
    },
    { event_type: 'step.stop', event_id: 'si-3', index: 0 },
    { event_type: 'step.start', event_id: 'si-4', index: 1, step: { type: 'model_output' } },
    { event_type: 'step.delta', event_id: 'si-5', index: 1, delta: { type: 'text', text: 'hi' } },
    { event_type: 'step.stop', event_id: 'si-6', index: 1 },
    { event_type: 'interaction.completed', event_id: 'si-7', interaction: { id: 'si-1', status: 'completed' } },
  ]
  const chunks = await collect(streamInteractions(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: [user('hi')], tools: [TOOL('bash')] },
    {
      route: 'google-generative-ai',
      interactionsToolRetrieval: 'explicit',
      store: true,
      background: false,
      transport: {
        create: async () => (async function* () { for (const event of events) yield event })(),
        get: async () => assert.fail('unexpected get'),
        cancel: async () => ({ status: 'cancelled' }),
      },
    },
  ))
  const finish = chunks.at(-1)
  assert.equal(finish.reason.kind, 'stop')
  assert.equal(JSON.stringify(finish.replayState).includes('system_input'), false)
  assert.deepEqual(finish.replayState.response.steps.map(step => step.type), ['model_output'])
})

test('generateContentHistory strips developer tool blocks for removed tools and keeps unchanged options identity', () => {
  const removed = {
    provider: PROVIDER,
    model: GOOGLE_API_MODEL,
    messages: [
      user('hi'),
      dev('dev-x', [{ type: 'text', text: 'keep me' }, { type: 'tool-addition', toolName: 'gone_tool' }]),
      user('go'),
    ],
  }
  const out = generateContentHistory(removed, GOOGLE_API_MODEL)
  const outDev = out.messages.find(message => message.role === 'developer')
  assert.ok(outDev)
  assert.deepEqual(outDev.content, [{ type: 'text', text: 'keep me' }])
  assert.equal(JSON.stringify(out).includes('tool-addition'), false)

  const emptyDev = {
    provider: PROVIDER,
    model: GOOGLE_API_MODEL,
    messages: [
      user('hi'),
      dev('dev-y', [{ type: 'tool-removal', toolName: 'gone' }]),
      user('go'),
    ],
  }
  const out2 = generateContentHistory(emptyDev, GOOGLE_API_MODEL)
  assert.equal(out2.messages.some(message => message.role === 'developer'), false)

  const unchanged = {
    provider: PROVIDER,
    model: GOOGLE_API_MODEL,
    messages: [user('hi'), asst('yo'), user('go')],
  }
  assert.equal(generateContentHistory(unchanged, GOOGLE_API_MODEL), unchanged)
})

const readRepoFile = rel => readFileSync(new URL('../' + rel, import.meta.url), 'utf8')

test('documentation and package version match the in-history implementation', () => {
  const pkg = JSON.parse(readRepoFile('package.json'))
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json version must be a valid semver string')

  const agents = readRepoFile('AGENTS.md')
  assert.ok(agents.includes("systemPromptUpdate: 'in-history'"), 'AGENTS.md must document systemPromptUpdate in-history')
  assert.ok(agents.includes("toolUpdate: 'in-history'"), 'AGENTS.md must document toolUpdate in-history')
  assert.equal(agents.includes("toolUpdate: 'addition-only'"), false, 'AGENTS.md must not keep the stale addition-only contract')

  const readme = readRepoFile('README.md')
  assert.ok(readme.includes('`' + pkg.version + '`'), 'README.md must match package.json version')
  for (const token of ['in-history', 'system_input', 'added_tools', 'removed_tools', 'tool_search', 'Vertex AI', 'v1beta']) {
    assert.ok(readme.includes(token), 'README.md must mention ' + token)
  }
  assert.equal(readme.includes("'addition-only'"), false, 'README.md must not keep the stale addition-only wording')

  const impl = readRepoFile('docs/implementation/README.md')
  assert.ok(impl.includes('v' + pkg.version), 'docs/implementation/README.md must match package.json version')
  for (const token of ['system_input', 'in-history', 'added_tools', 'removed_tools']) {
    assert.ok(impl.includes(token), 'docs/implementation/README.md must mention ' + token)
  }

  const decisions = readRepoFile('docs/implementation/DECISIONS.md')
  assert.ok(decisions.includes('v' + pkg.version), 'docs/implementation/DECISIONS.md must match package.json version')
  for (const token of ['in-history', 'system_input', 'added_tools', 'removed_tools', 'store: false', 'v1beta', '400', 'tool_search', 'toolHistory', 'degradeToolSearchInputSteps', 'downgradeToolChoiceToAuto']) {
    assert.ok(decisions.includes(token), 'docs/implementation/DECISIONS.md must mention ' + token)
  }

  const status = readRepoFile('docs/implementation/STATUS.md')
  assert.ok(status.includes('v' + pkg.version), 'docs/implementation/STATUS.md must match package.json version')
  assert.ok(status.includes('808'), 'STATUS.md must record the measured offline test count')
  assert.ok(status.includes('离线'), 'STATUS.md must label the offline test evidence')

  const changelog = readRepoFile('CHANGELOG.md')
  const firstHeading = changelog.split(/\r?\n/).find(line => line.startsWith('## '))
  assert.ok(
    firstHeading === '## [Unreleased]' || firstHeading?.startsWith('## [' + pkg.version + ']'),
    'CHANGELOG.md must start with [Unreleased] or the current release version heading',
  )
})

const MODEL_STEP_TYPES = new Set([
  'thought', 'model_output', 'function_call',
  'tool_search_call', 'tool_search_result', 'processing_call', 'processing_result',
])

function assertNoSystemInputInFunctionResultTurn(req, label) {
  for (let i = 0; i < req.input.length; i++) {
    if (req.input[i].type !== 'system_input') continue
    let j = i - 1
    while (j >= 0 && !MODEL_STEP_TYPES.has(req.input[j].type)) j--
    for (let k = j + 1; k < i; k++) {
      assert.notEqual(
        req.input[k].type,
        'function_result',
        label + ': system_input at index ' + i + ' must not share a model turn with function_result at index ' + k,
      )
    }
  }
}

test('P1-1: no system_input may leak into a function_result turn through an orphan tool receipt', async () => {
  const bash = TOOL('bash')
  const mid = TOOL('mcp__mid')
  const user1 = user('run')
  const call = nativeToolAssistant([user1], 'fc-1', 'bash', { cmd: 'ls' })
  const result = toolResult('fc-1', 'listing')
  const devMid = dev('dev-mid', [
    { type: 'text', text: 'mid note' },
    { type: 'tool-addition', toolName: 'mcp__mid' },
  ])
  const orphanReceipt = {
    role: 'tool',
    toolCallId: 'fc-orphan',
    isError: false,
    content: [{ type: 'text', text: 'orphan output' }],
  }
  const req = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user1, call, result, devMid, orphanReceipt, user('next')],
      tools: [bash, mid],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assertNoSystemInputInFunctionResultTurn(req, 'P1-1')
  assert.equal(
    inputTypes(req).includes('system_input'),
    false,
    'the deferred developer must fall through to the tail reminder instead of a mid-turn system_input',
  )
  assert.ok(topLevelNames(req).includes('mcp__mid'), 'the deferred tool must still be promoted at the tail')
  assert.ok(JSON.stringify(req.input.at(-1)).includes('mid note'))
  assertNoDanglingSystemInput(req, 'P1-1')
})

test('P1-4: explicit toolChoice pinned to an added_tools-only tool must not silently degrade', async () => {
  const bash = TOOL('bash')
  const added = TOOL('mcp__added')
  const pinnedChoice = { allowed_tools: { mode: 'any', tools: ['mcp__added'] } }
  const req = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [
        user('hi'),
        dev('dev-1', [{ type: 'tool-addition', toolName: 'mcp__added' }]),
        user('go'),
      ],
      tools: [bash, added],
      toolChoice: pinnedChoice,
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.ok(
    topLevelNames(req).includes('mcp__added'),
    'a pinned added_tools-only tool must be promoted into top-level tools instead of silently leaving tool_choice dangling',
  )
  assert.equal(systemInputs(req).some(step => addedNames(step).includes('mcp__added')), false)
  assert.deepEqual(req.generation_config.tool_choice, pinnedChoice)

  await assert.rejects(buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user('hi')],
      tools: undefined,
      toolChoice: 'any',
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  ))
})

test('P1-5: auto-mode defer judgement uses the full raw tool pool after P5 promotion', async () => {
  const first = TOOL('mcp__a')
  const tail = TOOL('mcp__tail')
  const user1 = user('run')
  const call = nativeToolAssistant([user1], 'fc-1', 'mcp__a', {})
  const result = toolResult('fc-1', 'ok')
  const devTail = dev('dev-tail', [
    { type: 'text', text: 'tail' },
    { type: 'tool-addition', toolName: 'mcp__tail' },
  ])
  const req = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user1, call, result, devTail],
      tools: [first, tail],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'auto' },
  )
  const map = Object.fromEntries((req.tools ?? []).filter(t => t.type === 'function').map(t => [t.name, t]))
  assert.ok(map.mcp__a, 'baseline tool must stay top-level')
  assert.ok(map.mcp__tail, 'tail-added tool must be promoted')
  assert.deepEqual(req.tools[0], { type: 'tool_search' })
  assert.equal(map.mcp__a.defer_loading, true, 'auto mode must defer a non-core baseline tool when the full raw pool has >= 2 tools')
  assert.equal(map.mcp__tail.defer_loading, true, 'the promoted tail tool must defer under the same full raw pool')
})

test('P1-2: native tool_search hits are promoted like immediate tool calls', async () => {
  const bash = TOOL('bash')
  const tail = TOOL('mcp__tail')
  const user1 = user('search')
  const content = [{ type: 'text', text: 'searching' }]
  const searchAsst = {
    role: 'assistant',
    content,
    source: {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      route: 'google-generative-ai',
      replayState: {
        response: {
          api: INTERACTIONS_REPLAY_API,
          provider: PROVIDER,
          model: GOOGLE_API_MODEL,
          route: 'google-generative-ai',
          contentHash: contentHash(content),
          historyHash: historyHash([user1]),
          steps: [
            { type: 'tool_search_call', id: 'ts-1', arguments: { function_names: ['mcp__tail'] } },
            { type: 'tool_search_result', call_id: 'ts-1', result: [{ type: 'function', name: 'mcp__tail' }] },
          ],
        },
      },
    },
  }
  const devMid = dev('dev-mid', [
    { type: 'text', text: 'note' },
    { type: 'tool-addition', toolName: 'mcp__tail' },
  ])
  const req = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user1, searchAsst, devMid, user('next')],
      tools: [bash, tail],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.ok(inputTypes(req).includes('tool_search_call'))
  assert.ok(
    topLevelNames(req).includes('mcp__tail'),
    'a tool hit by native tool_search must be promoted into top-level tools before it re-enters added_tools',
  )
  assert.equal(systemInputs(req).some(step => addedNames(step).includes('mcp__tail')), false)
  assertNoDanglingSystemInput(req, 'P1-2')
})

test('legacy path regression: Vertex AI explicit any without tools must not throw and must omit tool_choice', async () => {
  const anyReq = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: CARBON_MODEL,
      maxTokens: 1024,
      messages: [user('hi')],
      tools: undefined,
      toolChoice: 'any',
    },
    { route: 'google-vertex', interactionsToolRetrieval: 'explicit' },
  )
  assert.equal(anyReq.tools, undefined)
  assert.equal(anyReq.generation_config.tool_choice, undefined)
  assert.deepEqual(anyReq.input.map(step => step.type), ['user_input'])

  // allowed_tools with mode auto/none never requires top-level function tools on the legacy path.
  for (const mode of ['auto', 'none']) {
    const req = await buildInteractionRequest(
      {
        provider: PROVIDER,
        model: CARBON_MODEL,
        maxTokens: 1024,
        messages: [user('hi')],
        tools: undefined,
        toolChoice: { allowed_tools: { mode, tools: ['bash'] } },
      },
      { route: 'google-vertex', interactionsToolRetrieval: 'explicit' },
    )
    assert.equal(req.tools, undefined)
    assert.equal(req.generation_config.tool_choice, undefined)
  }

  // The same explicit any on a supported mid-convo route still rejects (no silent degradation).
  await assert.rejects(buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user('hi')],
      tools: undefined,
      toolChoice: 'any',
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  ))
})

test('P1-2 reverse: a tool already delivered through added_tools stays there when later referenced by native tool_search', async () => {
  const bash = TOOL('bash')
  const tail = TOOL('mcp__tail')
  const user1 = user('first')
  const dev1 = dev('dev-1', [{ type: 'tool-addition', toolName: 'mcp__tail' }])
  const user2 = user('second')
  const content = [{ type: 'text', text: 'searching again' }]
  const searchAsst = {
    role: 'assistant',
    content,
    source: {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      route: 'google-generative-ai',
      replayState: {
        response: {
          api: INTERACTIONS_REPLAY_API,
          provider: PROVIDER,
          model: GOOGLE_API_MODEL,
          route: 'google-generative-ai',
          contentHash: contentHash(content),
          historyHash: historyHash([user1, dev1, user2]),
          steps: [
            { type: 'tool_search_call', id: 'ts-2', arguments: { function_names: ['mcp__tail'] } },
            { type: 'tool_search_result', call_id: 'ts-2', result: [{ type: 'function', name: 'mcp__tail' }] },
          ],
        },
      },
    },
  }
  const dev2 = dev('dev-2', [{ type: 'text', text: 'after search' }])
  const user3 = user('third')
  const req = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user1, dev1, user2, searchAsst, dev2, user3],
      tools: [bash, tail],
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.ok(inputTypes(req).includes('tool_search_call'))
  assert.equal(topLevelNames(req).includes('mcp__tail'), false, 'a tool already delivered through added_tools must not be promoted later')
  assert.deepEqual(inputTypes(req), [
    'user_input', 'system_input', 'user_input',
    'tool_search_call', 'tool_search_result',
    'system_input', 'user_input',
  ])
  const steps = systemInputs(req)
  assert.deepEqual(addedNames(steps[0]), ['mcp__tail'])
  assert.equal(addedNames(steps[1]).includes('mcp__tail'), false)
})

test('Layer 1 (complete toolHistory): an unparseable native tool_search must not promote later-window additions into top-level tools', async () => {
  const bash = TOOL('bash')
  const tail = TOOL('mcp__tail')
  const user1 = user('first')
  const content = [{ type: 'text', text: 'semantic search' }]
  const searchAsst = {
    role: 'assistant',
    content,
    source: {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      route: 'google-generative-ai',
      replayState: {
        response: {
          api: INTERACTIONS_REPLAY_API,
          provider: PROVIDER,
          model: GOOGLE_API_MODEL,
          route: 'google-generative-ai',
          contentHash: contentHash(content),
          historyHash: historyHash([user1]),
          steps: [
            { type: 'tool_search_call', id: 'ts-u', arguments: {} },
            { type: 'tool_search_result', call_id: 'ts-u' },
          ],
        },
      },
    },
  }
  const devX = dev('dev-x', [{ type: 'tool-addition', toolName: 'mcp__tail' }])
  const toolHistory = { tools: [bash], updates: [{ messageId: 'dev-x', additions: [tail] }] }
  const req = await buildInteractionRequest(
    {
      provider: PROVIDER,
      model: GOOGLE_API_MODEL,
      maxTokens: 1024,
      messages: [user1, searchAsst, devX, user('next')],
      tools: [bash, tail],
      toolHistory,
    },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.ok(inputTypes(req).includes('tool_search_call'))
  assert.ok(inputTypes(req).includes('tool_search_result'))
  assert.equal(
    topLevelNames(req).includes('mcp__tail'),
    false,
    'Layer 1 must keep a later-window addition in added_tools when a prior native tool_search was unparseable',
  )
  assert.deepEqual(addedNames(systemInputs(req)[0]), ['mcp__tail'])
  assertNoDanglingSystemInput(req, 'Layer 1 unparseable search')
})

test('mid-conversation system_input added_tools canonicalizes parameter keys deterministically without altering array order', async () => {
  const bash = TOOL('bash')
  const makeMcp = shuffled => ({
    name: 'mcp__dynamic',
    description: 'Dynamic MCP tool',
    parameters: shuffled
      ? {
          properties: {
            beta: { enum: ['second', 'first'], type: 'string', description: 'b' },
            alpha: { type: 'object', properties: { y: { type: 'number' }, x: { type: 'boolean' } } },
          },
          required: ['beta', 'alpha'],
          type: 'object',
        }
      : {
          type: 'object',
          required: ['beta', 'alpha'],
          properties: {
            alpha: { properties: { x: { type: 'boolean' }, y: { type: 'number' } }, type: 'object' },
            beta: { description: 'b', type: 'string', enum: ['second', 'first'] },
          },
        },
  })
  const buildWith = shuffled => {
    const mcp = makeMcp(shuffled)
    const devAdd = dev('dev-add', [{ type: 'tool-addition', toolName: 'mcp__dynamic' }])
    return buildInteractionRequest(
      {
        provider: PROVIDER,
        model: GOOGLE_API_CARBON_MODEL,
        maxTokens: 1024,
        messages: [user('turn 1'), asst('ok'), devAdd, user('turn 2')],
        tools: [bash, mcp],
        toolHistory: { tools: [bash], updates: [{ messageId: 'dev-add', additions: [mcp] }] },
      },
      { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
    )
  }
  const req1 = await buildWith(false)
  const req2 = await buildWith(true)
  const added1 = systemInputs(req1)[0].added_tools[0]
  const added2 = systemInputs(req2)[0].added_tools[0]
  assert.equal(JSON.stringify(added1), JSON.stringify(added2))
  assert.deepEqual(Object.keys(added1.parameters), ['properties', 'required', 'type'])
  assert.deepEqual(Object.keys(added1.parameters.properties), ['alpha', 'beta'])
  assert.deepEqual(Object.keys(added1.parameters.properties.alpha.properties), ['x', 'y'])
  assert.deepEqual(added1.parameters.required, ['beta', 'alpha'])
  assert.deepEqual(added1.parameters.properties.beta.enum, ['second', 'first'])
})

test('multi-step tool-loop prefix monotonicity: mid-loop system update anchors chronologically and never slides to tail', async () => {
  const runCode = TOOL('run_code')
  const inspect = TOOL('argon_inspect', { deferLoading: true })
  const tools = [runCode, inspect]
  const build = msgs => buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_NEON_MODEL, maxTokens: 65536, messages: [...msgs], tools },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  const nativeCall = (prefix, callId) => {
    const content = [{ type: 'tool-call', id: callId, name: 'run_code', arguments: { code: callId } }]
    return {
      role: 'assistant',
      content,
      source: {
        provider: PROVIDER,
        model: GOOGLE_API_NEON_MODEL,
        route: 'google-generative-ai',
        replayState: {
          response: {
            api: INTERACTIONS_REPLAY_API,
            provider: PROVIDER,
            model: GOOGLE_API_NEON_MODEL,
            route: 'google-generative-ai',
            contentHash: contentHash(content),
            historyHash: historyHash(prefix),
            steps: [
              { type: 'thought', summary: [{ type: 'text', text: 'thinking ' + callId }] },
              { type: 'function_call', id: callId, name: 'run_code', arguments: { code: callId } },
            ],
          },
        },
      },
    }
  }
  const nativeReply = (prefix, text) => {
    const content = [{ type: 'text', text }]
    return {
      role: 'assistant',
      content,
      source: {
        provider: PROVIDER,
        model: GOOGLE_API_NEON_MODEL,
        route: 'google-generative-ai',
        replayState: {
          response: {
            api: INTERACTIONS_REPLAY_API,
            provider: PROVIDER,
            model: GOOGLE_API_NEON_MODEL,
            route: 'google-generative-ai',
            contentHash: contentHash(content),
            historyHash: historyHash(prefix),
            steps: [
              { type: 'thought', summary: [{ type: 'text', text: 'done' }] },
              { type: 'model_output', content: [{ type: 'text', text }] },
            ],
          },
        },
      },
    }
  }

  const msgs = [sys('Base system v1', 'sys-0'), user('Turn 1 prompt')]
  const reqT1S01 = await build(msgs)
  assert.equal(reqT1S01.system_instruction, 'Base system v1')

  // T1S02: tool call completes, skill loads and appends updated system/message + notice user_message
  msgs.push(nativeCall(msgs, 'fc-1'), toolResult('fc-1', 'skill loaded'))
  msgs.push(sys('Updated system v2 with office skill', 'sys-1'), user('notice-1'))
  const reqT1S02 = await build(msgs)

  // T1S03: next tool-loop step
  msgs.push(nativeCall(msgs, 'fc-2'), toolResult('fc-2', 'step 2 ok'), user('notice-2'))
  const reqT1S03 = await build(msgs)

  // T1S04: another tool-loop step with no notice user_message
  msgs.push(nativeCall(msgs, 'fc-3'), toolResult('fc-3', 'step 3 ok'))
  const reqT1S04 = await build(msgs)

  // T2S01: simulating a failed attempt (no assistant written) followed by new user turn
  msgs.push(user('Turn 2 continue'))
  const reqT2S01 = await build(msgs)

  // T2S15: assistant finally completes without a tool call, then Turn 4 user arrives
  msgs.push(nativeReply(msgs, 'Turn 2 complete'), user('Turn 4 prompt'))
  const reqT4S01 = await build(msgs)

  // T4S02: next step inside Turn 4
  msgs.push(nativeCall(msgs, 'fc-4'), toolResult('fc-4', 'step 4 ok'), user('notice-4'))
  const reqT4S02 = await build(msgs)

  const timeline = [
    ['T1S01', reqT1S01],
    ['T1S02', reqT1S02],
    ['T1S03', reqT1S03],
    ['T1S04', reqT1S04],
    ['T2S01', reqT2S01],
    ['T4S01', reqT4S01],
    ['T4S02', reqT4S02],
  ]
  const reminderIndex = reqT1S02.input.findIndex(
    s => s.type === 'user_input' && s.content?.some(b => b.type === 'text' && b.text.includes('Updated system v2 with office skill')),
  )
  assert.equal(reminderIndex, reqT1S02.input.length - 1, 'T1S02 emits the fallback reminder at its tail')

  for (let i = 0; i < timeline.length; i++) {
    const [label, req] = timeline[i]
    assert.equal(req.system_instruction, 'Base system v1', label + ': system_instruction must stay immutable')
    assert.deepEqual(req.tools, reqT1S01.tools, label + ': top-level tools must stay immutable')
    assertNoDanglingSystemInput(req, label)
    assertNoSystemInputInFunctionResultTurn(req, label)
    if (i > 0) {
      const [prevLabel, prevReq] = timeline[i - 1]
      assert.deepEqual(
        req.input.slice(0, prevReq.input.length),
        prevReq.input,
        `${label} must preserve ${prevLabel} input[] prefix byte-for-byte`,
      )
    }
    if (i >= 1) {
      const reminders = req.input
        .map((s, idx) => ({ idx, s }))
        .filter(({ s }) => s.type === 'user_input' && s.content?.some(b => b.type === 'text' && b.text.includes('Updated system v2 with office skill')))
      assert.equal(reminders.length, 1, label + ': system update reminder must appear exactly once')
      assert.equal(reminders[0].idx, reminderIndex, label + ': system update reminder must stay anchored at index ' + reminderIndex)
      assert.equal(systemInputs(req).length, 0, label + ': anchored reminder must not re-emit as a later system_input')
    }
  }
})

test('mid-tool-loop tool removal and removal-then-readd avoid duplicate or contradictory reminders and satisfy all HTTP 400 red lines', async () => {
  const bash = TOOL('bash')
  const helperV1 = TOOL('helper', { description: 'helper v1' })
  const helperV2 = TOOL('helper', { description: 'helper v2' })

  // Case A: mid-loop removal across multiple tool-loop steps, then clean user turn emits formal removed_tools.
  const u1 = user('start')
  const a1 = nativeToolAssistant([u1], 'fc-1', 'bash', { cmd: '1' })
  const r1 = toolResult('fc-1', 'ok1')
  const devRem = dev('dev-rem', [{ type: 'tool-removal', toolName: 'helper' }])
  const step2 = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: [u1, a1, r1, devRem], tools: [bash, helperV1] },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  const a2 = nativeToolAssistant([u1, a1, r1, devRem], 'fc-2', 'bash', { cmd: '2' })
  const r2 = toolResult('fc-2', 'ok2')
  const step3 = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: [u1, a1, r1, devRem, a2, r2], tools: [bash, helperV1] },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.deepEqual(step3.input.slice(0, step2.input.length), step2.input, 'Case A: step 3 preserves step 2 prefix')
  const remCountStep3 = step3.input.filter(s => s.type === 'user_input' && JSON.stringify(s).includes('tool-removal helper')).length
  assert.equal(remCountStep3, 1, 'Case A: removal reminder must not duplicate on subsequent tool-loop steps')

  const a3 = asst('all done')
  const u2 = user('next turn')
  const step4 = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: [u1, a1, r1, devRem, a2, r2, a3, u2], tools: [bash, helperV1] },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.deepEqual(step4.input.slice(0, step3.input.length), step3.input, 'Case A: step 4 preserves step 3 prefix')
  assert.ok(topLevelNames(step4).includes('helper'), 'Case A Red Line 3: baseline removed tool stays in top-level tools')
  const sysStepsA = systemInputs(step4)
  assert.equal(sysStepsA.length, 1, 'Case A: clean user turn emits formal removed_tools system_input')
  assert.deepEqual(sysStepsA[0].removed_tools, [{ type: 'function', name: 'helper' }])
  assert.equal(sysStepsA[0].added_tools, undefined)
  assert.equal('content' in sysStepsA[0], false, 'Case A: pure tool removal omits content')
  assertNoDanglingSystemInput(step4, 'Case A')
  assertNoSystemInputInFunctionResultTurn(step4, 'Case A')

  // Case B: same-window removal-then-readd mid-loop must NOT emit contradictory tool-removal prose,
  // and must emit legal same-step removed_tools + added_tools replacement on the next clean user turn.
  const devReplace = dev('dev-replace', [
    { type: 'tool-removal', toolName: 'helper' },
    { type: 'tool-addition', toolName: 'helper' },
  ])
  const toolHistoryB = {
    tools: [bash, helperV1],
    updates: [{ messageId: 'dev-replace', additions: [helperV2] }],
  }
  const repStep2 = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: [u1, a1, r1, devReplace], tools: [bash, helperV2], toolHistory: toolHistoryB },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  const repReminder = repStep2.input.at(-1).content[0].text
  assert.ok(repReminder.includes('helper will become available on the next user turn'), 'Case B: announces deferred re-addition')
  assert.equal(repReminder.includes('tool-removal helper'), false, 'Case B: must not emit contradictory tool-removal line when tool is active again')

  const a2b = nativeToolAssistant([u1, a1, r1, devReplace], 'fc-2b', 'bash', { cmd: '2b' })
  const r2b = toolResult('fc-2b', 'ok2b')
  const repStep3 = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: [u1, a1, r1, devReplace, a2b, r2b], tools: [bash, helperV2], toolHistory: toolHistoryB },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  assert.deepEqual(repStep3.input.slice(0, repStep2.input.length), repStep2.input, 'Case B: step 3 preserves step 2 prefix without duplicating reminder')
  assert.equal(repStep3.input.filter(s => s.type === 'user_input' && JSON.stringify(s).includes('will become available')).length, 1)

  const repStep4 = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: [u1, a1, r1, devReplace, a2b, r2b, asst('done'), user('turn 2')], tools: [bash, helperV2], toolHistory: toolHistoryB },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  const sysStepsB = systemInputs(repStep4)
  assert.equal(sysStepsB.length, 1)
  assert.deepEqual(sysStepsB[0].removed_tools, [{ type: 'function', name: 'helper' }], 'Case B Red Line 2: must remove before re-adding baseline tool')
  assert.deepEqual(addedNames(sysStepsB[0]), ['helper'])
  assert.equal(sysStepsB[0].added_tools[0].description, 'helper v2')
  assert.equal('content' in sysStepsB[0], false)
  assertNoDanglingSystemInput(repStep4, 'Case B')
  assertNoSystemInputInFunctionResultTurn(repStep4, 'Case B')

  // Case C: cross-step removal (before a2) then re-add (before a3) within the same tool loop, then clean user turn.
  const devReadd = dev('dev-readd', [{ type: 'tool-addition', toolName: 'helper' }])
  const toolHistoryC = {
    tools: [bash, helperV1],
    updates: [
      { messageId: 'dev-rem', additions: [] },
      { messageId: 'dev-readd', additions: [helperV2] },
    ],
  }
  const cStep3 = await buildInteractionRequest(
    { provider: PROVIDER, model: GOOGLE_API_MODEL, maxTokens: 1024, messages: [u1, a1, r1, devRem, a2, r2, devReadd, asst('done'), user('turn 2')], tools: [bash, helperV2], toolHistory: toolHistoryC },
    { route: 'google-generative-ai', interactionsToolRetrieval: 'explicit' },
  )
  const remindersC = cStep3.input.filter(s => s.type === 'user_input' && s.content?.[0]?.text?.startsWith('<system-reminder>'))
  assert.equal(remindersC.length, 2)
  assert.ok(remindersC[0].content[0].text.includes('tool-removal helper'))
  assert.ok(remindersC[1].content[0].text.includes('helper will become available on the next user turn'))
  assert.equal(remindersC[1].content[0].text.includes('tool-removal helper'), false)
  const sysStepsC = systemInputs(cStep3)
  assert.equal(sysStepsC.length, 1)
  assert.deepEqual(sysStepsC[0].removed_tools, [{ type: 'function', name: 'helper' }])
  assert.deepEqual(addedNames(sysStepsC[0]), ['helper'])
  assert.equal(sysStepsC[0].added_tools[0].description, 'helper v2')
  assertNoDanglingSystemInput(cStep3, 'Case C')
  assertNoSystemInputInFunctionResultTurn(cStep3, 'Case C')
})

