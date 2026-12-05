import assert from 'node:assert/strict'
import {test} from 'node:test'
import {shared} from '../runtime.js'
import * as plugin from '../index.js'
import {PROVIDER,MODEL,CARBON_MODEL,resolveConfigValues,ensureGemini4ApiClientPatch,installGemini4PiAiPatch} from '../adapter.js'
import {LONG_DECODE_SYMBOL} from '../generate-content.js'
const {Context}=await shared('@deepseek-ai/cordis')
const {default:LlmRuntime}=await shared('@deepseek-ai/dsh-llm')
const {PiAiAdapter}=await shared('@deepseek-ai/dsh-llm-pi-ai')
const {GoogleGenAI}=await shared('@google/genai')
const {default:ToolRuntime}=await shared('@deepseek-ai/dsh-tools')
const NativeToolExecutor=await shared('@deepseek-ai/dsh-tool-executor-native').then(m=>m.default??m,()=>null)
const runTool=async(ctx,spec)=>NativeToolExecutor?(await ctx.tools.execute({calls:[{type:'tool-call',id:spec.callId,name:spec.name,arguments:JSON.stringify(spec.arguments)}],agent:spec.agent,signal:spec.signal})).results[0].result:ctx.tools.execute(spec)
const {default:SystemPrompt}=await shared('@deepseek-ai/dsh-system-prompt')
const {estimateToolsTokens}=await shared('@deepseek-ai/dsh-token-meter/estimate')
test('real Cordis activation/disposal preserves host services and removes adapter patches',async()=>{
 const current=PiAiAdapter.prototype.current
 const clientProto=Object.getPrototypeOf(new GoogleGenAI({apiKey:'fixture'}).apiClient)
 const requestStream=clientProto.requestStream
 const ctx=new Context()
 await ctx.plugin(LlmRuntime)
 try{
  for(let i=0;i<2;i++){
   const fiber=ctx.plugin(plugin,{maxTokens:1048576});await fiber
   assert.ok(ctx.llm.listProviders().some(x=>x.id===PROVIDER))
   assert.equal(typeof ctx.get('vertexArgonDiagnostics')?.queryInteraction,'function')
   assert.equal((await ctx.get('vertexArgonDiagnostics').listRequests({sessionId:'fixture-session'})).ok,true)
   const models=await ctx.llm.listModels(PROVIDER)
   assert.ok(models.some(x=>x.id===CARBON_MODEL))
   assert.equal(models.some(x=>x.id===MODEL),false)
   const prepared=await ctx.llm.prepareCall({provider:PROVIDER,model:CARBON_MODEL})
   assert.equal(prepared.config.maxTokens,917504)
   // Legacy Argon sessions still prepare cleanly via Carbon auto-routing without appearing in picker.
   const legacyPrepared=await ctx.llm.prepareCall({provider:PROVIDER,model:MODEL})
   assert.equal(legacyPrepared.config.maxTokens,917504)
   await fiber.dispose()
   assert.ok(!ctx.llm.listProviders().some(x=>x.id===PROVIDER))
   assert.equal(PiAiAdapter.prototype.current,current)
   assert.equal(clientProto.requestStream,requestStream)
  }
 }finally{await ctx.fiber.dispose()}
})
test('inspection tool mounts, executes through real policy pipeline and disposes with its dependencies',async t=>{
 const ctx=new Context();await ctx.plugin(LlmRuntime);await ctx.plugin(SystemPrompt)
 let registry=ctx.plugin(ToolRuntime);await registry
 let executor=NativeToolExecutor?ctx.plugin(NativeToolExecutor):null;if(executor)await executor
 const baseline=await ctx.systemPrompt.assemble()
 try{
  for(let i=0;i<2;i++){
   const fiber=ctx.plugin(plugin,{});await fiber
   try{
    const schema=ctx.tools.schemas().find(tool=>tool.name==='argon_inspect')
    assert.equal(schema.deferLoading,true)
    if(i===0){
     const after=await ctx.systemPrompt.assemble()
     assert.deepEqual(after.sections,baseline.sections);assert.deepEqual(after.contexts,baseline.contexts)
     const beforeTokens=estimateToolsTokens({tools:baseline.tools}),afterTokens=estimateToolsTokens({tools:after.tools})
     assert.ok(afterTokens>beforeTokens)
     t.diagnostic(JSON.stringify({fixture:'isolated first-turn Host assembly, no tool-search projection',method:'Host fixed heuristic, not Google CountTokens',beforeTokens,afterTokens,delta:afterTokens-beforeTokens,deferred:schema.deferLoading}))
    }
    const result=await runTool(ctx,{callId:'inspect-fixture',name:'argon_inspect',arguments:{action:'list'},agent:{id:'fixture-session'},signal:new AbortController().signal})
    assert.equal(result.isError,false);assert.deepEqual(result.value,{ok:true,records:[]})
    const denied=ctx.tools.guard(()=> 'fixture policy denial')
    const refused=await runTool(ctx,{callId:'inspect-denied',name:'argon_inspect',arguments:{action:'query',route:'google-generative-ai',id:'never-dispatched'},agent:{id:'fixture-session'},signal:new AbortController().signal})
    assert.equal(refused.isError,true);denied()
    if(i===0){if(executor)await executor.dispose();await registry.dispose();registry=ctx.plugin(ToolRuntime);await registry;if(NativeToolExecutor){executor=ctx.plugin(NativeToolExecutor);await executor}assert.ok(ctx.tools.get('argon_inspect'))}
   }finally{await fiber.dispose()}
   assert.equal(ctx.tools.get('argon_inspect'),undefined)
  }
 }finally{await ctx.fiber.dispose()}
})
test('removed paid JSON command stays absent across plugin and command-runtime reloads',async()=>{
 const {default:SessionStore}=await shared('@deepseek-ai/dsh-session')
 const {default:CommandRuntime}=await shared('@deepseek-ai/dsh-commands')
 const ctx=new Context();await ctx.plugin(LlmRuntime);await ctx.plugin(SessionStore);await ctx.plugin(SystemPrompt);await ctx.plugin(ToolRuntime)
 let runtime=ctx.plugin(CommandRuntime);await runtime
 try{
  for(let i=0;i<2;i++){
   const fiber=ctx.plugin(plugin,{});await fiber
   try{
    const agent={id:'command-registration-'+i,ctx,session:ctx.sessions.create('command-registration-'+i)}
    assert.equal(ctx.commands.view(agent).get('argon-json'),undefined);assert.equal(ctx.tools.get('argon-json'),undefined)
    assert.ok(ctx.tools.get('argon_inspect'))
    if(i===0){await runtime.dispose();runtime=ctx.plugin(CommandRuntime);await runtime;assert.equal(ctx.commands.view(agent).get('argon-json'),undefined)}
   }finally{await fiber.dispose()}
   assert.equal(ctx.commands.view({ctx}).get('argon-json'),undefined)
  }
 }finally{await ctx.fiber.dispose()}
})
test('new configuration preserves legacy defaults and validates protocol enum',()=>{
 const cfg=plugin.Config({})
 assert.equal(cfg.googleProtocol.get(),'generate-content')
 assert.equal(cfg.vertexProtocol.get(),'generate-content')
 assert.equal(cfg.interactionsBackground.get(),false)
 assert.equal(cfg.allowInteractionStorage.get(),false)
 assert.equal(cfg.allowGeminiFilesApi.get(),false)
 assert.equal(cfg.interactionsToolRetrieval.get(),'explicit')
 assert.equal(cfg.maxTokens.get(),65536)
 assert.throws(()=>plugin.Config({googleProtocol:'auto-fallback'}))
 assert.throws(()=>plugin.Config({interactionsToolRetrieval:'invalid'}))
 assert.throws(()=>resolveConfigValues({allowInteractionStorage:'false'}),/explicit booleans/)
 assert.throws(()=>resolveConfigValues({allowGeminiFilesApi:'true'}),/explicit boolean/)
})
test('raw storage attach failure closes its newly opened domain reservation',async()=>{
 const rootDisposers=[],storageInitializers=[],childDisposers=[];let closed=0
 const ctx={get:()=>undefined,llm:{registerAdapter:()=>()=>{}},effect:fn=>{const d=fn();if(typeof d==='function')rootDisposers.push(d)},inject:(keys,fn)=>{if(keys.includes('storageDomain'))storageInitializers.push(fn)}}
 try{
  plugin.apply(ctx,{})
  await storageInitializers[0]({effect:fn=>childDisposers.push(fn()),storageDomain:{open:async spec=>{assert.equal(spec.name,'vertex_argon_responses');return {table(){throw Error('broken table')},close:async()=>{closed++}}}},logger:{warn:()=>{}}})
  assert.equal(closed,1)
  for(const dispose of childDisposers)await dispose()
  assert.equal(closed,1)

  // Background taskHub storageDomain detaches cleanly and recovers on subsequent storageDomain reload.
  let taskCloses=0
  const makeTaskDomain=()=>{const rows=new Map();return {table:()=>({get:k=>rows.get(k),get size(){return rows.size},entries:()=>rows.entries(),put:async(k,v)=>rows.set(k,v),delete:async k=>rows.delete(k)}),close:async()=>{taskCloses++}}}
  const taskDisposers1=[],taskDisposers2=[]
  await storageInitializers[1]({effect:fn=>taskDisposers1.push(fn()),storageDomain:{open:async spec=>{assert.equal(spec.name,'vertex_argon_interactions');return makeTaskDomain()}},logger:{warn:()=>{}}})
  for(const dispose of taskDisposers1)await dispose()
  assert.equal(taskCloses,1)
  await storageInitializers[1]({effect:fn=>taskDisposers2.push(fn()),storageDomain:{open:async spec=>{assert.equal(spec.name,'vertex_argon_interactions');return makeTaskDomain()}},logger:{warn:()=>{}}})
  for(const dispose of taskDisposers2)await dispose()
  assert.equal(taskCloses,2)
 }finally{for(const dispose of rootDisposers.reverse())await dispose()}
})


test('repeated API-client ensure disposers preserve newer wrappers and cannot release a later patch', async () => {
 const proto=Object.getPrototypeOf(new GoogleGenAI({apiKey:'fixture'}).apiClient)
 const original=proto.requestStream
 try {
  for(const releaseDuplicate of [false,true]) {
   const seen=[],sentinel={fixture:true}
   function baseline(request){seen.push({receiver:this,request});return sentinel}
   proto.requestStream=baseline
   const first=ensureGemini4ApiClientPatch(),patched=proto.requestStream
   const duplicate=ensureGemini4ApiClientPatch()
   assert.equal(proto.requestStream,patched)
   function later(request){return patched.call(this,request)}
   proto.requestStream=later
   ;(releaseDuplicate?duplicate:first)()
   assert.equal(proto.requestStream,later)
   const receiver={},request={httpOptions:{[LONG_DECODE_SYMBOL]:{enabled:true}}}
   assert.equal(proto.requestStream.call(receiver,request),sentinel)
   assert.deepEqual(seen,[{receiver,request}])
   const next=ensureGemini4ApiClientPatch(),nextWrapper=proto.requestStream
   assert.notEqual(nextWrapper,later)
   first();duplicate()
   assert.equal(proto.requestStream,nextWrapper)
   next();assert.equal(proto.requestStream,later)
  }
 } finally {ensureGemini4ApiClientPatch()();proto.requestStream=original}
})

test('native patch disposal preserves later current/provider wrappers and makes retained delegates inert', async () => {
 const proto=PiAiAdapter.prototype,originalCurrent=proto.current,originalPrepareCall=proto.prepareCall,originalProtoStream=proto.stream
 const result={fixture:true}
 let rawStreamCalls=0
 const provider={id:'google',getModels:()=>[],stream(){rawStreamCalls++;return result},streamSimple(){return result}}
 const snapshot={profiles:new Map([['google',{piProvider:provider,reasoning:'medium'}]])}
 proto.current=function(){return snapshot}
 proto.prepareCall=async function(p,m){return{model:{id:m},stream:()=>result}}
 proto.stream=async function*(o){yield o}
 const baseline=proto.current,baselinePrepare=proto.prepareCall,baselineProtoStream=proto.stream
 const baselineStream=provider.stream,baselineStreamSimple=provider.streamSimple
 const dispose=installGemini4PiAiPatch()
 try {
  assert.equal(proto.current(),snapshot)
  const current=proto.current,prepare=proto.prepareCall,pStream=proto.stream
  const pvdStream=provider.stream,pvdStreamSimple=provider.streamSimple
  function laterCurrent(){return current.call(this)}
  function laterPrepare(...args){return prepare.apply(this,args)}
  async function* laterProtoStream(...args){yield* pStream.apply(this,args)}
  function laterPvdStream(...args){return pvdStream.apply(this,args)}
  function laterStream(...args){return pvdStreamSimple.apply(this,args)}
  proto.current=laterCurrent;proto.prepareCall=laterPrepare;proto.stream=laterProtoStream
  provider.stream=laterPvdStream;provider.streamSimple=laterStream
  dispose();dispose()
  assert.equal(proto.current,laterCurrent);assert.equal(proto.prepareCall,laterPrepare);assert.equal(proto.stream,laterProtoStream)
  assert.equal(provider.stream,laterPvdStream);assert.equal(provider.streamSimple,laterStream)
  assert.equal(proto.current(),snapshot)
  assert.equal(provider.streamSimple({id:MODEL,api:'google-generative-ai'},{}),result)
  assert.equal(rawStreamCalls,0)
  assert.equal(provider.stream({id:MODEL,api:'google-generative-ai'},{}),result)
  assert.equal(rawStreamCalls,1)
  assert.equal(provider.stream,laterPvdStream);assert.equal(provider.streamSimple,laterStream)
  // Normal disposal must still restore exactly the methods this installation owns.
  proto.current=baseline;proto.prepareCall=baselinePrepare;proto.stream=baselineProtoStream
  provider.stream=baselineStream;provider.streamSimple=baselineStreamSimple
  const again=installGemini4PiAiPatch();proto.current();again()
  assert.equal(proto.current,baseline);assert.equal(proto.prepareCall,baselinePrepare);assert.equal(proto.stream,baselineProtoStream)
  assert.equal(provider.stream,baselineStream);assert.equal(provider.streamSimple,baselineStreamSimple)
 } finally {dispose();proto.current=originalCurrent;proto.prepareCall=originalPrepareCall;proto.stream=originalProtoStream}
})

test('plugin entry wires live native settings and its response hub into the inspection service', async () => {
 const {googleProvider}=await shared('@earendil-works/pi-ai/providers/google')
 const cfg={longDecode:false,googleServiceTier:'priority',retainRawResponses:false}
 const live=Object.fromEntries(Object.keys(cfg).map(key=>[key,{get:()=>cfg[key]}]))
 const ctx=new Context();await ctx.plugin(LlmRuntime)
 const originalFetch=globalThis.fetch,wire=[]
 const model={id:MODEL,name:MODEL,provider:'google',api:'google-generative-ai',baseUrl:'https://generativelanguage.googleapis.com/v1beta',reasoning:true,input:['text'],contextWindow:1048576,maxTokens:131072,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}
 const provider={...googleProvider(),getModels:()=>[model]}
 const native=new PiAiAdapter({profiles:()=>new Map([['google',{piProvider:provider,reasoning:'medium'}]])})
 globalThis.fetch=async(_url,init)=>{
  wire.push(JSON.parse(init.body))
  return new Response('data: '+JSON.stringify({candidates:[{content:{role:'model',parts:[{text:'retained native fixture'}]},finishReason:'STOP'}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:2,totalTokenCount:12}})+'\n\n',{headers:{'Content-Type':'text/event-stream'}})
 }
 try {
  const fiber=ctx.plugin({inject:['llm'],apply:child=>plugin.apply(child,live)});await fiber
  try {
   native.current()
   const service=ctx.get('vertexArgonDiagnostics')
   for(const enabled of [false,true,false]) {
    cfg.longDecode=enabled;cfg.googleServiceTier=enabled?'flex':'priority';cfg.retainRawResponses=enabled
    const sessionId='native-wiring-'+wire.length
    const out=[]
    for await(const chunk of provider.streamSimple(model,{messages:[{role:'user',content:'fixture',timestamp:0}]},{apiKey:'fixture',maxTokens:131072,sessionId}))out.push(chunk)
    assert.equal(out.at(-1).type,'done')
    const listed=await service.listRequests({sessionId})
    assert.equal(listed.ok,true);assert.equal(listed.records.length,1)
    const record=listed.records[0]
    assert.equal(record.serviceTier.requested,cfg.googleServiceTier)
    assert.equal(wire.at(-1).service_tier,cfg.googleServiceTier)
    assert.equal(record.responseCapture.status,enabled?'captured':'disabled')
    const details=await service.getRequest({sessionId,requestId:record.id})
    assert.equal(details.record.longDecodeEnabled,enabled)
    assert.equal(details.record.configuredMaxTokens,enabled?131072:65536)
    const raw=await service.readResponse({sessionId,requestId:record.id})
    assert.equal(raw.page.status,enabled?'available':'not-retained')
    if(enabled)assert.match(raw.page.frame.text,/retained native fixture/)
   }
  } finally {await fiber.dispose()}
 } finally {globalThis.fetch=originalFetch;await ctx.fiber.dispose()}
})

test('file slicing tool stays absent by default, hot-toggles via volatile updates, survives tools reload, and disposes cleanly', async () => {
 const cfg={allowGeminiFilesApi:false}
 const live={allowGeminiFilesApi:{get:()=>cfg.allowGeminiFilesApi}}
 const ctx=new Context()
 await ctx.plugin(LlmRuntime)
 await ctx.plugin(SystemPrompt)
 let registry=ctx.plugin(ToolRuntime);await registry
 try {
  const fiber=ctx.plugin({inject:['llm'],apply:child=>plugin.apply(child,live)});await fiber
  try {
   assert.equal(ctx.tools.get('argon_slice_file'),undefined,'default-off consent must not register argon_slice_file')
   assert.equal(ctx.tools.schemas().some(tool=>tool.name==='argon_slice_file'),false)

   cfg.allowGeminiFilesApi=true
   ctx.emit('loader/volatile-update')
   assert.ok(ctx.tools.get('argon_slice_file'),'enabling allowGeminiFilesApi must hot-register argon_slice_file')
   const schema=ctx.tools.schemas().find(tool=>tool.name==='argon_slice_file')
   assert.equal(schema?.deferLoading,true)

   await registry.dispose()
   registry=ctx.plugin(ToolRuntime);await registry
   assert.ok(ctx.tools.get('argon_slice_file'),'argon_slice_file must re-register when tools service reloads while enabled')
   assert.equal(ctx.tools.schemas().find(tool=>tool.name==='argon_slice_file')?.deferLoading,true)

   cfg.allowGeminiFilesApi=false
   ctx.emit('loader/volatile-update')
   assert.equal(ctx.tools.get('argon_slice_file'),undefined,'disabling allowGeminiFilesApi must hot-unregister argon_slice_file')

   cfg.allowGeminiFilesApi=true
   ctx.emit('loader/volatile-update')
   assert.ok(ctx.tools.get('argon_slice_file'))
  } finally {
   await fiber.dispose()
  }
  assert.equal(ctx.tools.get('argon_slice_file'),undefined,'disposing plugin must clean up argon_slice_file')

  // Direct mount with allowGeminiFilesApi: true registers immediately with deferLoading: true.
  const optedInFiber=ctx.plugin(plugin,{allowGeminiFilesApi:true});await optedInFiber
  try {
   const schema=ctx.tools.schemas().find(tool=>tool.name==='argon_slice_file')
   assert.ok(schema)
   assert.equal(schema.deferLoading,true)
  } finally {
   await optedInFiber.dispose()
  }
  assert.equal(ctx.tools.get('argon_slice_file'),undefined)
 } finally {
  await ctx.fiber.dispose()
 }
})

test('file slicing tool registration failure does not poison lastSnap and disabling revokes in-flight consent', async () => {
 const { mkdirSync, mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
 const { join } = await import('node:path')
 const tmpBase = join(import.meta.dirname, '..', '.tmp')
 mkdirSync(tmpBase, { recursive: true })
 const dir = mkdtempSync(join(tmpBase, 'argon-slice-lifecycle-'))
 const pdfPath = join(dir, 'sample.pdf')
 writeFileSync(pdfPath, '%PDF-1.4\nfixture\n')
 const originalFetch = globalThis.fetch
 const cfg = { allowGeminiFilesApi: false }
 const live = { allowGeminiFilesApi: { get: () => cfg.allowGeminiFilesApi } }
 const listeners = new Map()
 let registeredTools = new Map()
 let failNextRegister = true
 let registerAttempts = 0
 const rootDisposers = []
 const toolDisposers = []
 const ctx = {
  get: key => key === 'launchEnvironment' ? { get: name => name === 'GOOGLE_API_KEY' ? { value: 'fixture-key' } : undefined } : undefined,
  llm: { registerAdapter: () => Object.assign(() => {}, { replace: () => {} }) },
  effect: fn => { const d = fn(); if (typeof d === 'function') rootDisposers.push(d) },
  on: (event, fn) => {
   if (!listeners.has(event)) listeners.set(event, [])
   listeners.get(event).push(fn)
  },
  emit: (event, ...args) => { for (const fn of listeners.get(event) ?? []) fn(...args) },
  inject: (keys, fn) => {
   if (keys.length === 1 && keys[0] === 'tools') {
    fn({
     logger: { warn: () => {} },
     effect: ef => { const d = ef(); if (typeof d === 'function') toolDisposers.push(d) },
     tools: {
      register: tool => {
       registerAttempts++
       if (failNextRegister) {
        failNextRegister = false
        throw new Error('transient register failure')
       }
       registeredTools.set(tool.name, tool)
       return () => { registeredTools.delete(tool.name) }
      },
     },
    })
   }
  },
 }
 let uploadStartedResolve
 const uploadStarted = new Promise(resolve => { uploadStartedResolve = resolve })
 let fetchAborted = false
 globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
  uploadStartedResolve()
  const onAbort = () => {
   fetchAborted = true
   reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  }
  if (init?.signal?.aborted) onAbort()
  else init?.signal?.addEventListener('abort', onAbort, { once: true })
 })
 try {
  plugin.apply(ctx, live)
  assert.equal(registeredTools.has('argon_slice_file'), false)

  // First volatile update fails tools.register; must NOT poison lastSnap.
  cfg.allowGeminiFilesApi = true
  ctx.emit('loader/volatile-update')
  assert.equal(registerAttempts, 1)
  assert.equal(registeredTools.has('argon_slice_file'), false)

  // Retrying volatile update with the SAME config value must retry registration and succeed.
  ctx.emit('loader/volatile-update')
  assert.equal(registerAttempts, 2)
  assert.equal(registeredTools.has('argon_slice_file'), true)

  // Start an upload through the registered tool, then disable allowGeminiFilesApi mid-flight.
  const tool = registeredTools.get('argon_slice_file')
  const execPromise = tool.execute(
   { path: pdfPath, startPage: 1, endPage: 1 },
   {
    callId: 'revoke-inflight-1',
    agent: { id: 'sess-revoke', modelSelection: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon-google' }) } },
    signal: new AbortController().signal,
   },
  )
  await uploadStarted
  cfg.allowGeminiFilesApi = false
  ctx.emit('loader/volatile-update')
  assert.equal(registeredTools.has('argon_slice_file'), false, 'disabling allowGeminiFilesApi must unregister tool')
  const toolResult = await execPromise
  assert.equal(fetchAborted, true, 'disabling allowGeminiFilesApi must trigger revokeConsent and abort in-flight upload')
  assert.equal(toolResult.ok, false)
  assert.equal(toolResult.code, 'ARGON_FILE_SLICING_DISABLED')
 } finally {
  globalThis.fetch = originalFetch
  for (const d of toolDisposers.reverse()) await d()
  for (const d of rootDisposers.reverse()) await d()
  rmSync(dir, { recursive: true, force: true })
 }
})

test('initial mount registration failure retries on same-snapshot volatile update and revokeConsent survives unrelated config throw', async () => {
 const { mkdirSync, mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
 const { join } = await import('node:path')
 const tmpBase = join(import.meta.dirname, '..', '.tmp')
 mkdirSync(tmpBase, { recursive: true })
 const dir = mkdtempSync(join(tmpBase, 'argon-slice-mount-retry-'))
 const pdfPath = join(dir, 'sample.pdf')
 writeFileSync(pdfPath, '%PDF-1.4\nfixture\n')
 const originalFetch = globalThis.fetch
 const cfg = { allowGeminiFilesApi: true, throwReasoning: false }
 const live = {
  allowGeminiFilesApi: { get: () => cfg.allowGeminiFilesApi },
  reasoning: {
   get: () => {
    if (cfg.throwReasoning) throw new Error('unrelated config getter failure')
    return 'medium'
   },
  },
 }
 const listeners = new Map()
 const registeredTools = new Map()
 let failNextRegister = true
 let registerAttempts = 0
 const rootDisposers = []
 const toolDisposers = []
 const ctx = {
  get: key => key === 'launchEnvironment' ? { get: name => name === 'GOOGLE_API_KEY' ? { value: 'fixture-key' } : undefined } : undefined,
  llm: { registerAdapter: () => Object.assign(() => {}, { replace: () => {} }) },
  effect: fn => { const d = fn(); if (typeof d === 'function') rootDisposers.push(d) },
  on: (event, fn) => {
   if (!listeners.has(event)) listeners.set(event, [])
   listeners.get(event).push(fn)
  },
  emit: (event, ...args) => { for (const fn of listeners.get(event) ?? []) fn(...args) },
  inject: (keys, fn) => {
   if (keys.length === 1 && keys[0] === 'tools') {
    fn({
     logger: { warn: () => {} },
     effect: ef => { const d = ef(); if (typeof d === 'function') toolDisposers.push(d) },
     tools: {
      register: tool => {
       registerAttempts++
       if (failNextRegister) {
        failNextRegister = false
        throw new Error('initial mount register failure')
       }
       registeredTools.set(tool.name, tool)
       return () => { registeredTools.delete(tool.name) }
      },
     },
    })
   }
  },
 }
 let uploadStartedResolve
 const uploadStarted = new Promise(resolve => { uploadStartedResolve = resolve })
 let fetchAborted = false
 globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
  uploadStartedResolve()
  const onAbort = () => {
   fetchAborted = true
   reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  }
  if (init?.signal?.aborted) onAbort()
  else init?.signal?.addEventListener('abort', onAbort, { once: true })
 })
 try {
  // Initial mount with allowGeminiFilesApi: true fails tools.register; must NOT leave orphan syncer.
  plugin.apply(ctx, live)
  assert.equal(registerAttempts, 1)
  assert.equal(registeredTools.has('argon_slice_file'), false)

  // Same-snapshot volatile update must retry because sliceToolSyncFailed is true!
  ctx.emit('loader/volatile-update')
  assert.equal(registerAttempts, 2)
  assert.equal(registeredTools.has('argon_slice_file'), true)

  // Start an upload, then revoke allowGeminiFilesApi while another unrelated config getter throws.
  const tool = registeredTools.get('argon_slice_file')
  const execPromise = tool.execute(
   { path: pdfPath, startPage: 1, endPage: 1 },
   {
    callId: 'revoke-on-unrelated-throw-1',
    agent: { id: 'sess-throw-revoke', modelSelection: { current: () => ({ provider: PROVIDER, model: 'gemini-4-neon-google' }) } },
    signal: new AbortController().signal,
   },
  )
  await uploadStarted
  cfg.allowGeminiFilesApi = false
  cfg.throwReasoning = true
  assert.throws(() => ctx.emit('loader/volatile-update'), /unrelated config getter failure/)
  const toolResult = await execPromise
  assert.equal(fetchAborted, true, 'revokeConsent must fire before resolveConfigValues even if another config getter throws')
  assert.equal(toolResult.ok, false)
  assert.equal(toolResult.code, 'ARGON_FILE_SLICING_DISABLED')
 } finally {
  globalThis.fetch = originalFetch
  for (const d of toolDisposers.reverse()) await d()
  for (const d of rootDisposers.reverse()) await d()
  rmSync(dir, { recursive: true, force: true })
 }
})

