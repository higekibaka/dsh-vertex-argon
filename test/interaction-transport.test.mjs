import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { interactionsEndpoint, inferInteractionsApiVersion, createInteractionsTransport } from '../interaction-transport.js'
import { fetchErrorCodes } from '../diagnostics.js'
const google = 'google-generative-ai', vertex = 'google-vertex'
test('optional tier observer failure does not replace the real response',async()=>{
 let observations=0
 const transport=createInteractionsTransport({endpoint:'https://example.test/interactions',getHeaders:async()=>({}),onResponse:()=>{observations++;throw new Error('observer-only')},fetchImpl:async()=>new Response(JSON.stringify({id:'fixture'}),{headers:{'x-gemini-service-tier':'standard','Content-Type':'application/json'}})})
 assert.deepEqual(await transport.create({stream:false}),{id:'fixture'});assert.equal(observations,1)
})

test('uses the documented endpoint for each route and auth mode', () => {
  assert.equal(interactionsEndpoint({ route: google }), 'https://generativelanguage.googleapis.com/v1beta/interactions')
  assert.equal(interactionsEndpoint({ route: google, baseURL: 'https://proxy.example/google/v1beta/' }), 'https://proxy.example/google/v1beta/interactions')
  assert.equal(interactionsEndpoint({ route: vertex, project: 'test-p' }), 'https://aiplatform.googleapis.com/v1beta1/projects/test-p/locations/global/interactions')
  assert.equal(interactionsEndpoint({ route: vertex, apiKey: true }), 'https://aiplatform.googleapis.com/v1beta1/locations/global/interactions')
  assert.equal(interactionsEndpoint({ route: vertex, project: 'p', location: 'us' }), 'https://aiplatform.us.rep.googleapis.com/v1beta1/projects/p/locations/us/interactions')
  assert.equal(interactionsEndpoint({ route: vertex, project: 'p', baseURL: 'https://proxy.example/v1beta1/projects/p/locations/global/interactions' }), 'https://proxy.example/v1beta1/projects/p/locations/global/interactions')
})
test('refuses ambiguous or unsafe endpoint configuration', () => {
  for (const baseURL of ['https://user:secret@example.com', 'https://example.com/?key=secret', 'http://example.com', 'file:///tmp/file']) assert.throws(() => interactionsEndpoint({ route: google, baseURL }))
  assert.throws(() => interactionsEndpoint({ route: vertex }))
  assert.throws(() => interactionsEndpoint({ route: vertex, project: 'p', location: 'us-central1' }))
  assert.throws(() => interactionsEndpoint({ route: 'unknown' }))
  assert.throws(() => interactionsEndpoint({ route: vertex, project: 'p', baseURL: 'https://us-central1-aiplatform.googleapis.com' }), /regional/)
})
function fixture(fetchImpl, extra = {}) {
  return createInteractionsTransport({ endpoint: interactionsEndpoint({ route: google }), getHeaders: async () => ({ 'x-goog-api-key': 'fixture-only' }), fetchImpl, ...extra })
}
test('preserves raw event objects across arbitrary byte splits and CRLF framing', async () => {
  const source = ': ping\r\nid: event-1\r\nevent: step.delta\r\ndata: {"index":0,"delta":{"type":"text","text":"你好"}}\r\n\r\ndata: {"event_type":"interaction.completed",\r\ndata: "event_id":"event-2","interaction":{"status":"completed"}}\r\n\r\n'
  const bytes = new TextEncoder().encode(source)
  const stream = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close() } })
  const seen = []
  const t = fixture(async (url, init) => {
    assert.equal(init.headers.get('Api-Revision'), '2026-05-20')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.get('x-goog-api-key'), 'fixture-only')
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
  })
  for await (const e of await t.create({ stream: true })) seen.push(e)
  assert.equal(seen[0].delta.text, '你好')
  assert.equal(seen[0].event_id, 'event-1')
  assert.equal(seen[0].event_type, 'step.delta')
  assert.equal(seen[1].interaction.status, 'completed')
})
test('GET encodes resource IDs/cursors and refreshes auth; cancellation uses its own signal', async () => {
  const calls = []; let auth = 0
  const t = fixture(async (url, init) => { calls.push({ url: String(url), init }); return new Response('{"status":"cancelled"}', { headers: { 'Content-Type': 'application/json' } }) }, { getHeaders: async () => ({ Authorization: 'Bearer fixture-' + (++auth) }), revision: null })
  await t.get('a/b', { last_event_id: 'event? x' })
  const abort = new AbortController(); abort.abort()
  await assert.rejects(t.get('a', { signal: abort.signal }), { name: 'AbortError' })
  await t.cancel('a/b')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/interactions/a%2Fb?last_event_id=event%3F+x')
  assert.equal(calls[1].url.endsWith('/a%2Fb/cancel'), true)
  assert.equal(calls[1].init.signal.aborted, false)
  assert.equal(calls[1].init.headers.has('Api-Revision'), false)
  assert.equal(auth, 2)
})
test('aborting authentication cannot hang cleanup or create an ambiguous remote task', async () => {
  const c=new AbortController();let sent=0
  const t=fixture(async()=>{sent++;return new Response('{}')},{getHeaders:()=>new Promise(()=>{})})
  const result=t.create({input:'fixture'},{signal:c.signal})
  queueMicrotask(()=>c.abort())
  await assert.rejects(result,e=>e.name==='AbortError'&&e.requestSubmitted===false)
  assert.equal(sent,0)
})
test('does not retry POST or leak provider error bodies', async () => {
  let calls = 0
  const t = fixture(async () => { calls++; return new Response('SECRET_PROMPT_AND_KEY', { status: 503 }) })
  await assert.rejects(t.create({ input: 'synthetic' }), e => e.status === 503 && !e.message.includes('SECRET'))
  assert.equal(calls, 1)
})
test('provider retry hints are bounded and never read from the error body', async () => {
  let calls = 0
  const t = fixture(async () => { calls++; return new Response('{"error":{"message":"PRIVATE_PROVIDER_TEXT"}}', { status: 503, headers: { 'Retry-After': '2' } }) })
  await assert.rejects(t.create({ input: 'synthetic' }), e => e.status === 503 && e.code === 'SERVER' && e.phase === 'fetch' && e.retryDelayMs === 2200 && !e.message.includes('PRIVATE'))
  assert.equal(calls, 1)
})
test('absent provider retry hints leave the transport error unchanged', async () => {
  const t = fixture(async () => new Response('', { status: 503 }))
  await assert.rejects(t.create({}), e => e.status === 503 && !('retryDelayMs' in e))
})
test('HTTP 402 uses safe billing guidance without reading provider bodies or retrying POST', async () => {
  for (const stream of [false, true]) {
    let calls = 0, bodyReads = 0, cancellations = 0
    const t = fixture(async (_url, init) => {
      calls++
      assert.equal(init.method, 'POST')
      return new Response(new ReadableStream({
        pull(controller) {
          bodyReads++
          controller.enqueue(new TextEncoder().encode('SECRET_PROVIDER SECRET_KEY SECRET_REQUEST fixture-only'))
          controller.close()
        },
        cancel() { cancellations++ },
      }, { highWaterMark: 0 }), { status: 402, statusText: 'SECRET_PROVIDER SECRET_KEY SECRET_REQUEST' })
    })
    await assert.rejects(t.create({ input: 'SECRET_REQUEST', stream }), error => {
      assert.equal(error.name, 'ApiError')
      assert.equal(error.code, 'PAYMENT_REQUIRED')
      assert.equal(error.cause.code, 'PAYMENT_REQUIRED')
      assert.equal(error.message, 'Google Interactions request rejected for billing (HTTP 402 Payment Required). Check your Google prepaid credit balance and add credits if depleted. Do not retry automatically; requests cannot succeed until credits are added.')
      return safeFailure(error, 'fetch', 402)
    })
    assert.equal(calls, 1)
    assert.equal(bodyReads, 0)
    assert.equal(cancellations, 1)
  }
})
test('non-402 HTTP failures retain existing codes, messages, and status without POST retries', async () => {
  for (const [status, code] of [[400, 'INVALID_REQUEST'], [401, 'INVALID_REQUEST'], [403, 'INVALID_REQUEST'], [404, 'INVALID_REQUEST'], [409, 'INVALID_REQUEST'], [429, 'RATE_LIMIT'], [500, 'SERVER'], [503, 'SERVER'], [504, 'SERVER']]) {
    let calls = 0
    const t = fixture(async (_url, init) => {
      calls++
      assert.equal(init.method, 'POST')
      return new Response('SECRET_PROVIDER SECRET_KEY SECRET_REQUEST', { status })
    })
    await assert.rejects(t.create({ input: 'SECRET_REQUEST' }), error => {
      assert.equal(error.name, 'ApiError')
      assert.equal(error.code, code)
      assert.equal(error.message, 'Google Interactions request failed (HTTP ' + status + ').')
      return safeFailure(error, 'fetch', status)
    })
    assert.equal(calls, 1)
  }
})
test('rejects malformed JSON and wrong stream content types', async () => {
  const t = fixture(async () => new Response('data: {broken}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }))
  await assert.rejects(async () => { for await (const e of await t.create({ stream: true })) void e }, /invalid SSE JSON/)
  const json = fixture(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }))
  await assert.rejects(json.create({ stream: true }), /non-SSE/)
})

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function resetError() {
  const cause = Object.assign(new Error('SECRET_KEY SECRET_REQUEST SECRET_PROVIDER'), { code: 'ECONNRESET' })
  return Object.assign(new TypeError('SECRET_KEY SECRET_REQUEST SECRET_PROVIDER', { cause }), { code: 'ECONNRESET', requestSubmitted: false })
}
function safeFailure(error, phase, status) {
  assert.equal(error.phase, phase)
  assert.equal(error.status, status)
  assert.equal(error.requestSubmitted, phase === 'pre-dispatch' ? false : undefined)
  assert.doesNotMatch(inspect(error, { depth: 20 }), /SECRET_KEY|SECRET_REQUEST|SECRET_PROVIDER|fixture-only/)
  assert.doesNotMatch(JSON.stringify(error), /SECRET_KEY|SECRET_REQUEST|SECRET_PROVIDER|fixture-only/)
  return true
}

test('already-aborted network and preparation signals cannot authenticate or fetch', async () => {
  for (const key of ['signal', 'preDispatchSignal']) {
    const controller = new AbortController()
    controller.abort()
    let auth = 0, sent = 0
    const t = fixture(async () => { sent++; return new Response('{}') }, { getHeaders: () => { auth++; return {} } })
    await assert.rejects(t.create({}, { [key]: controller.signal }), error => {
      assert.equal(error.name, 'AbortError')
      assert.equal(error.cause.name, 'AbortError')
      return safeFailure(error, 'pre-dispatch', undefined)
    })
    assert.equal(auth, 0)
    assert.equal(sent, 0)
  }
})

test('pre-dispatch Stop interrupts pending auth and late auth cannot submit', async () => {
  const stop = new AbortController(), started = deferred(), auth = deferred()
  let sent = 0
  const t = fixture(async () => { sent++; return new Response('{}') }, {
    getHeaders: () => { started.resolve(); return auth.promise },
  })
  const result = t.create({}, { preDispatchSignal: stop.signal })
  await started.promise
  stop.abort()
  await assert.rejects(result, error => safeFailure(error, 'pre-dispatch', undefined))
  auth.resolve({ 'x-goog-api-key': 'fixture-only' })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(sent, 0)
})

test('auth failures retain diagnostic code/name/cause without secret messages', async () => {
  let sent = 0
  const t = fixture(async () => { sent++; return new Response('{}') }, { getHeaders: async () => { throw resetError() } })
  await assert.rejects(t.create({}), error => {
    assert.equal(error.name, 'TypeError')
    assert.equal(error.code, 'ECONNRESET')
    assert.equal(error.cause.cause.code, 'ECONNRESET')
    return safeFailure(error, 'pre-dispatch', undefined)
  })
  assert.equal(sent, 0)
})

test('unserializable JSON never fetches and preserves safe diagnostics', async () => {
  const circular = { input: 'SECRET_REQUEST' }; circular.self = circular
  for (const body of [circular, { input: 1n }, { toJSON() { throw resetError() } }, { toJSON() {} }, () => {}]) {
    let sent = 0
    const t = fixture(async () => { sent++; return new Response('{}') })
    await assert.rejects(t.create(body), error => {
      assert.equal(error.name, 'TypeError')
      assert.equal(error.cause.name, 'TypeError')
      return safeFailure(error, 'pre-dispatch', undefined)
    })
    assert.equal(sent, 0)
  }
})

test('invalid Headers and create metadata failures are known pre-dispatch failures', async () => {
  let sent = 0
  const fetch = async () => { sent++; return new Response('{}') }
  const badHeaders = fixture(fetch, { getHeaders: () => ({ 'x-goog-api-key': 'SECRET_KEY\nSECRET_REQUEST' }) })
  await assert.rejects(badHeaders.create({}), error => safeFailure(error, 'pre-dispatch', undefined))
  const t = fixture(fetch)
  await assert.rejects(t.create({ get stream() { throw resetError() } }), error => safeFailure(error, 'pre-dispatch', undefined))
  assert.equal(sent, 0)
})

test('Stop during Headers preparation or JSON serialization prevents fetch', async () => {
  for (const stage of ['headers', 'json']) {
    const stop = new AbortController()
    let sent = 0
    const t = fixture(async () => { sent++; return new Response('{}') }, {
      getHeaders: () => stage === 'headers' ? { authorization: { toString() { stop.abort(); return 'SECRET_KEY' } } } : {},
    })
    const body = stage === 'json' ? { toJSON() { stop.abort(); return { input: 'SECRET_REQUEST' } } } : {}
    await assert.rejects(t.create(body, { preDispatchSignal: stop.signal }), error => safeFailure(error, 'pre-dispatch', undefined))
    assert.equal(sent, 0)
  }
})

test('pre-dispatch signal cannot abort fetch or JSON body after dispatch', async () => {
  const stop = new AbortController(), network = new AbortController()
  const dispatched = deferred(), headers = deferred(), body = deferred(), reading = deferred()
  let effective
  const t = fixture((_url, init) => {
    effective = init.signal
    assert.equal(init.method, 'POST')
    assert.equal(init.body, '{"input":"synthetic"}')
    dispatched.resolve()
    return headers.promise
  })
  const result = t.create({ input: 'synthetic' }, { signal: network.signal, preDispatchSignal: stop.signal })
  await dispatched.promise
  stop.abort()
  assert.equal(effective.aborted, false)
  headers.resolve({ status: 200, ok: true, json: () => { reading.resolve(); return body.promise } })
  await reading.promise
  assert.equal(effective.aborted, false)
  body.resolve({ id: 'created' })
  assert.deepEqual(await result, { id: 'created' })
  network.abort()
  assert.equal(effective.aborted, true)
})

test('the network signal still aborts fetch and asynchronous JSON reading', async () => {
  for (const phase of ['fetch', 'response-body']) {
    const network = new AbortController(), waiting = deferred()
    const t = fixture((_url, init) => {
      const blocked = () => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        waiting.resolve()
      })
      return phase === 'fetch' ? blocked() : Promise.resolve({ status: 200, ok: true, json: blocked })
    })
    const result = t.create({}, { signal: network.signal, preDispatchSignal: new AbortController().signal })
    await waiting.promise
    network.abort()
    await assert.rejects(result, error => {
      assert.equal(error.name, 'AbortError')
      return safeFailure(error, phase, phase === 'fetch' ? undefined : 200)
    })
  }
})

test('sync and async ECONNRESET after fetch invocation submit only one POST', async () => {
  for (const asyncFailure of [false, true]) {
    let calls = 0
    const t = fixture((_url, init) => {
      calls++
      assert.equal(init.method, 'POST')
      if (asyncFailure) return Promise.reject(resetError())
      throw resetError()
    })
    await assert.rejects(t.create({ input: 'SECRET_REQUEST' }), error => {
      assert.equal(error.name, 'TypeError')
      assert.equal(error.code, 'ECONNRESET')
      assert.equal(error.cause.cause.code, 'ECONNRESET')
      return safeFailure(error, 'fetch', undefined)
    })
    assert.equal(calls, 1)
  }
})

test('reused transport failures cannot carry stale submission verdicts across phases', async () => {
  let preflightError, dispatchedError, calls = 0
  const before = fixture(() => assert.fail('preflight must not fetch'), { getHeaders: () => { throw resetError() } })
  await assert.rejects(before.create({}), error => { preflightError = error; return safeFailure(error, 'pre-dispatch', undefined) })
  const after = fixture(() => { calls++; throw preflightError })
  await assert.rejects(after.create({}), error => {
    dispatchedError = error
    assert.equal(error.code, 'ECONNRESET')
    return safeFailure(error, 'fetch', undefined)
  })
  const beforeAgain = fixture(() => assert.fail('preflight must not fetch'), { getHeaders: () => { throw dispatchedError } })
  await assert.rejects(beforeAgain.create({}), error => safeFailure(error, 'pre-dispatch', undefined))
  assert.equal(calls, 1)
})

test('HTTP 200 JSON body reset retains status and phase, never a false submission verdict', async () => {
  let calls = 0
  const t = fixture(async () => {
    calls++
    return { status: 200, ok: true, json: async () => { await Promise.resolve(); throw resetError() } }
  })
  await assert.rejects(t.create({}), error => {
    assert.equal(error.code, 'ECONNRESET')
    return safeFailure(error, 'response-body', 200)
  })
  assert.equal(calls, 1)
})

test('response header failures retain the already received HTTP status', async () => {
  const t = fixture(async () => ({ status: 200, ok: true, get headers() { throw resetError() } }))
  await assert.rejects(t.create({ stream: true }), error => safeFailure(error, 'fetch', 200))
})

test('SSE reset after the first ID retains HTTP 200 and stream phase', async () => {
  let calls = 0, chunks = 0
  const stream = new ReadableStream({
    pull(controller) {
      if (chunks++ === 0) controller.enqueue(new TextEncoder().encode('data: {"interaction":{"id":"created"}}\n\n'))
      else controller.error(resetError())
    },
  }, { highWaterMark: 0 })
  const t = fixture(async () => { calls++; return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }) })
  const events = await t.create({ stream: true })
  assert.equal((await events.next()).value.interaction.id, 'created')
  await assert.rejects(events.next(), error => {
    assert.equal(error.code, 'ECONNRESET')
    return safeFailure(error, 'stream', 200)
  })
  assert.equal(calls, 1)
})

test('SSE ignores Stop after dispatch but remains attached to network cancellation', async () => {
  const stop = new AbortController(), network = new AbortController()
  const t = fixture(async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true })
      controller.enqueue(new TextEncoder().encode('data: {"interaction":{"id":"created"}}\n\n'))
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } }))
  const events = await t.create({ stream: true }, { signal: network.signal, preDispatchSignal: stop.signal })
  stop.abort()
  assert.equal((await events.next()).value.interaction.id, 'created')
  const next = events.next()
  network.abort()
  await assert.rejects(next, error => {
    assert.equal(error.name, 'AbortError')
    return safeFailure(error, 'stream', 200)
  })
})

test('malformed provider JSON and SSE never leak provider text through cause or stack', async () => {
  for (const stream of [false, true]) {
    const text = stream ? 'data: SECRET_PROVIDER SECRET_KEY SECRET_REQUEST\n\n' : 'SECRET_PROVIDER SECRET_KEY SECRET_REQUEST'
    const t = fixture(async () => new Response(text, { headers: { 'Content-Type': stream ? 'text/event-stream' : 'application/json' } }))
    const result = async () => {
      const response = await t.create({ stream })
      if (stream) for await (const event of response) void event
    }
    await assert.rejects(result, error => {
      assert.equal(error.name, 'SyntaxError')
      assert.equal(error.cause.name, 'SyntaxError')
      return safeFailure(error, stream ? 'stream' : 'response-body', 200)
    })
  }
})

test('non-2xx JSON responses extract allowlisted error codes and RetryInfo without echoing error.message', async () => {
  const observed = []
  const t = fixture(async () => new Response(JSON.stringify({
    error: {
      code: 400,
      status: 'INVALID_ARGUMENT',
      message: 'SECRET_PROMPT SECRET_KEY should never appear in Error.message',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3s' }],
    },
  }), {
    status: 400,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  }), { onErrorBody: (status, body) => observed.push({ status, body }) })
  await assert.rejects(t.create({ input: 'SECRET_REQUEST' }), error => {
    assert.equal(error.code, 'INVALID_REQUEST')
    assert.equal(error.upstreamCode, 'INVALID_ARGUMENT')
    assert.equal(error.cause.code, 'INVALID_ARGUMENT')
    assert.equal(error.message, 'Google Interactions request failed (HTTP 400 INVALID_ARGUMENT).')
    assert.equal(error.retryDelayMs, 3200)
    return safeFailure(error, 'fetch', 400)
  })
  assert.equal(observed.length, 1)
  assert.equal(observed[0].status, 400)
  assert.equal(observed[0].body.error.status, 'INVALID_ARGUMENT')

  // Lowercase Interactions error.code normalizes to UPPER_SNAKE_CASE on cause.code/upstreamCode while top-level code stays backward compatible.
  const modelNotFound = fixture(async () => new Response(JSON.stringify({
    error: { code: 'model_not_found', message: 'SECRET_PROVIDER' },
  }), { status: 404, headers: { 'Content-Type': 'application/json' } }))
  await assert.rejects(modelNotFound.create({}), error => {
    assert.equal(error.code, 'INVALID_REQUEST')
    assert.equal(error.upstreamCode, 'MODEL_NOT_FOUND')
    assert.equal(error.cause.code, 'MODEL_NOT_FOUND')
    assert.equal(error.message, 'Google Interactions request failed (HTTP 404 MODEL_NOT_FOUND).')
    return safeFailure(error, 'fetch', 404)
  })

  const untrusted = fixture(async () => new Response(JSON.stringify({
    error: { status: 'SECRET_PROVIDER_LEAK', code: 'SECRET_KEY', message: 'SECRET_REQUEST' },
  }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
  await assert.rejects(untrusted.create({}), error => {
    assert.equal(error.code, 'INVALID_REQUEST')
    assert.equal(error.upstreamCode, undefined)
    assert.equal(error.message, 'Google Interactions request failed (HTTP 400).')
    return safeFailure(error, 'fetch', 400)
  })
})

test('oversized or malformed non-2xx JSON falls back silently without secondary parse errors, and onErrorBody exceptions are isolated', async () => {
  const oversized = fixture(async () => new Response(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', pad: 'x'.repeat(70000) } }), {
    status: 400,
    headers: { 'Content-Type': 'application/json' },
  }))
  await assert.rejects(oversized.create({}), error => {
    assert.equal(error.code, 'INVALID_REQUEST')
    assert.equal(error.message, 'Google Interactions request failed (HTTP 400).')
    return safeFailure(error, 'fetch', 400)
  })

  const broken = fixture(async () => new Response('{not-json SECRET_KEY', {
    status: 503,
    headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
  }))
  await assert.rejects(broken.create({}), error => {
    assert.equal(error.code, 'SERVER')
    assert.equal(error.retryDelayMs, 1200)
    assert.equal(error.message, 'Google Interactions request failed (HTTP 503).')
    return safeFailure(error, 'fetch', 503)
  })

  let observerCalled = 0
  const throwingObserver = fixture(async () => new Response(JSON.stringify({
    error: { status: 'RESOURCE_EXHAUSTED', details: [{ retryDelay: { seconds: 2, nanos: 500000000 } }] },
  }), { status: 429, headers: { 'Content-Type': 'application/json' } }), {
    onErrorBody: () => { observerCalled++; throw new Error('observer boom') },
  })
  await assert.rejects(throwingObserver.create({}), error => {
    assert.equal(error.code, 'RATE_LIMIT')
    assert.equal(error.upstreamCode, 'RESOURCE_EXHAUSTED')
    assert.equal(error.cause.code, 'RESOURCE_EXHAUSTED')
    assert.equal(error.retryDelayMs, 2700)
    assert.equal(error.message, 'Google Interactions request failed (HTTP 429 RESOURCE_EXHAUSTED).')
    return safeFailure(error, 'fetch', 429)
  })
  assert.equal(observerCalled, 1)
})

test('streaming create and get omit the rigid wall-clock timeout while non-streaming calls keep bounded timeouts', async () => {
  const signals = []
  const t = fixture(async (_url, init) => {
    signals.push(init.signal)
    const accept = init.headers.get('accept')
    if (accept === 'text/event-stream') {
      return new Response('data: {"event_type":"interaction.completed","interaction":{"status":"completed"}}\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }
    return new Response(JSON.stringify({ status: 'completed' }), { headers: { 'Content-Type': 'application/json' } })
  })
  for await (const _e of await t.create({ stream: true })) {}
  for await (const _e of await t.get('id-1', { stream: true })) {}
  await t.get('id-1', { stream: false })
  await t.cancel('id-1')
  await t.delete('id-1')
  assert.equal(signals[0], undefined)
  assert.equal(signals[1], undefined)
  assert.ok(signals[2] instanceof AbortSignal)
  assert.ok(signals[3] instanceof AbortSignal)
  assert.ok(signals[4] instanceof AbortSignal)
})

test('P1-8 & P2: dual error.status/error.code extraction (including HTTP 402) and /v1/interactions apiVersion detection', async () => {
  const dual400 = fixture(async () => new Response(JSON.stringify({
    error: { status: 'FAILED_PRECONDITION', code: 'model_not_found', message: 'SECRET_KEY' },
  }), { status: 400, headers: { 'Content-Type': 'application/json' } }))
  await assert.rejects(dual400.create({}), error => {
    assert.equal(error.code, 'INVALID_REQUEST')
    assert.equal(error.upstreamCode, 'FAILED_PRECONDITION')
    assert.deepEqual(error.upstreamCodes, ['FAILED_PRECONDITION', 'MODEL_NOT_FOUND'])
    const codes = fetchErrorCodes(error)
    assert.ok(codes.includes('FAILED_PRECONDITION'))
    assert.ok(codes.includes('MODEL_NOT_FOUND'))
    return safeFailure(error, 'fetch', 400)
  })

  const dual402 = fixture(async () => new Response(JSON.stringify({
    error: { status: 'RESOURCE_EXHAUSTED', code: 'quota_exceeded', message: 'SECRET_KEY' },
  }), { status: 402, headers: { 'Content-Type': 'application/json' } }))
  await assert.rejects(dual402.create({}), error => {
    assert.equal(error.code, 'PAYMENT_REQUIRED')
    assert.equal(error.cause.code, 'PAYMENT_REQUIRED')
    assert.deepEqual(error.upstreamCodes, ['RESOURCE_EXHAUSTED', 'QUOTA_EXCEEDED'])
    const codes = fetchErrorCodes(error)
    assert.ok(codes.includes('PAYMENT_REQUIRED'))
    assert.ok(codes.includes('RESOURCE_EXHAUSTED'))
    assert.ok(codes.includes('QUOTA_EXCEEDED'))
    return safeFailure(error, 'fetch', 402)
  })

  assert.equal(inferInteractionsApiVersion('https://generativelanguage.googleapis.com/v1/interactions', google), 'v1')
  assert.equal(inferInteractionsApiVersion('https://generativelanguage.googleapis.com/v1beta/interactions', google), 'v1beta')
  assert.equal(inferInteractionsApiVersion('https://aiplatform.googleapis.com/v1beta1/projects/p/locations/global/interactions', vertex), 'v1beta1')
  assert.equal(inferInteractionsApiVersion('https://aiplatform.googleapis.com/v1/projects/p/locations/global/interactions', vertex), 'v1')
  assert.equal(inferInteractionsApiVersion('https://proxy.example/interactions', google), 'v1beta')
})

test('nested Node fetch cause codes (without top-level code) surface in error.code and message without leaking secrets', async () => {
  // 1) Real Node undici fetch() shape: TypeError('fetch failed', { cause: Error(code: 'ECONNRESET') }) with no top-level code.
  const nestedReset = fixture(async () => {
    const inner = Object.assign(new Error('SECRET_KEY read ECONNRESET'), { code: 'ECONNRESET' })
    throw new TypeError('fetch failed', { cause: inner })
  })
  await assert.rejects(nestedReset.create({ input: 'SECRET_REQUEST' }), error => {
    assert.equal(error.name, 'TypeError')
    assert.equal(error.code, 'ECONNRESET')
    assert.equal(error.message, 'Google Interactions fetch failed (ECONNRESET).')
    assert.equal(error.cause.code, undefined)
    assert.equal(error.cause.cause.code, 'ECONNRESET')
    return safeFailure(error, 'fetch', undefined)
  })

  // 2) Nested SSE stream drop retains HTTP 200 and includes the allowlisted code.
  let chunks = 0
  const dropStream = new ReadableStream({
    pull(controller) {
      if (chunks++ === 0) controller.enqueue(new TextEncoder().encode('data: {"interaction":{"id":"created"}}\n\n'))
      else controller.error(new TypeError('terminated', { cause: Object.assign(new Error('SECRET_PROVIDER'), { code: 'ECONNRESET' }) }))
    },
  }, { highWaterMark: 0 })
  const streamReset = fixture(async () => new Response(dropStream, { headers: { 'Content-Type': 'text/event-stream' } }))
  const events = await streamReset.create({ stream: true })
  assert.equal((await events.next()).value.interaction.id, 'created')
  await assert.rejects(events.next(), error => {
    assert.equal(error.code, 'ECONNRESET')
    assert.equal(error.message, 'Google Interactions stream failed (HTTP 200 ECONNRESET).')
    return safeFailure(error, 'stream', 200)
  })

  // 3) AggregateError inside cause (e.g. Node autoSelectFamily ECONNREFUSED) surfaces allowlisted code.
  const aggFail = fixture(async () => {
    const agg = new AggregateError([Object.assign(new Error('SECRET_KEY connect ECONNREFUSED'), { code: 'ECONNREFUSED' })], 'SECRET_PROVIDER')
    throw new TypeError('fetch failed', { cause: agg })
  })
  await assert.rejects(aggFail.create({}), error => {
    assert.equal(error.code, 'ECONNREFUSED')
    assert.equal(error.message, 'Google Interactions fetch failed (ECONNREFUSED).')
    return safeFailure(error, 'fetch', undefined)
  })

  // 4) Bare TypeError('fetch failed') falls back to FETCH_FAILED.
  const bareFetchFail = fixture(async () => { throw new TypeError('fetch failed') })
  await assert.rejects(bareFetchFail.create({}), error => {
    assert.equal(error.code, 'FETCH_FAILED')
    assert.equal(error.message, 'Google Interactions fetch failed (FETCH_FAILED).')
    return safeFailure(error, 'fetch', undefined)
  })

  // 5) Non-allowlisted custom codes never enter message, and nested non-allowlisted codes are not promoted.
  const unallowlistedNested = fixture(async () => {
    const inner = Object.assign(new Error('SECRET_KEY'), { code: 'SECRET_CUSTOM_CODE' })
    throw new TypeError('SECRET_PROVIDER', { cause: inner })
  })
  await assert.rejects(unallowlistedNested.create({}), error => {
    assert.equal(error.code, undefined)
    assert.equal(error.message, 'Google Interactions fetch failed.')
    assert.equal(error.phase, 'fetch')
    assert.equal(error.status, undefined)
    return true
  })

  const unallowlistedTop = fixture(async () => {
    throw Object.assign(new Error('SECRET_PROVIDER'), { code: 'CUSTOM_LOCAL_ERR' })
  })
  await assert.rejects(unallowlistedTop.create({}), error => {
    assert.equal(error.code, 'CUSTOM_LOCAL_ERR')
    assert.equal(error.message, 'Google Interactions fetch failed.')
    return safeFailure(error, 'fetch', undefined)
  })
})

