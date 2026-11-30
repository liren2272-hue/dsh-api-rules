// Regression: dynamic-upstream card inputs must accept typing when the route snapshot
// has NO `id` field (exactly how the host builds saved[id] in load(): map[r.id]={configured,...}).
// Before the fix, the field onFocus called upBegin(snap) with snap.id=undefined, so
// upEditId was undefined, upEditing stayed false, and the apiKey input's value was
// forced to '' (no mask dots) while baseUrl fell back to the old URL.
// This test asserts the INPUT VALUE becomes visible after typing (the old test only
// checked upDraft.apiKey, which is written even when upEditing=false).
// Set HARNESS_TARGET to an older bundle path to run a negative control.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const bundlePath = process.env.HARNESS_TARGET || join(root, 'lib', 'client.js')
const bundleSrc = readFileSync(bundlePath, 'utf8')

const Fragment = Symbol('Fragment')
let hookList = null, hookIdx = 0
const pending = []
const React = {
  Fragment,
  createElement(type, props, ...children) {
    if (typeof type === 'function') return type({ ...(props || {}), children })
    return { type, props: props || {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true) }
  },
  useState(init) {
    const i = hookIdx++
    if (hookList[i] === undefined) hookList[i] = { v: typeof init === 'function' ? init() : init }
    const slot = hookList[i]
    return [slot.v, (nv) => { slot.v = typeof nv === 'function' ? nv(slot.v) : nv; pending.push('rerender') }]
  },
  useRef(init) {
    const i = hookIdx++
    if (hookList[i] === undefined) hookList[i] = { current: init }
    return hookList[i]
  },
  useEffect(fn) { pending.push(fn) },
  useLayoutEffect(fn) { pending.push(fn) },
  useCallback(fn) { return (...a) => fn(...a) },
  useMemo(fn) { return fn() },
};
const ReactDOM = { createRoot: () => ({ render() {} }), render() {} };

globalThis.window = { __ModuleLoader__: { records: [], load(def) { this.records.push(def) }, get(id) { return this.records.find((r) => r.id === id) } } };
globalThis.document = { body: {}, head: {}, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {} }), querySelector: () => null };

// The host returns routes WITH id (needed for active=routes.find(r=>r.id===activeTab)).
// The component itself builds saved[id] WITHOUT id (map[r.id]={configured,...}) — that
// missing-id snapshot is exactly what broke upBegin(snap) in the old code.
const route = {
  id: 'intern-ai', label: 'Intern-AI', needsCredential: false, credentialKind: 'managed',
  configured: true, akHint: 'VTIH', skHint: '', baseUrl: '', authorizationHint: '',
  adminUrl: '', autoLaunched: false, updatedAt: null, models: 11,
  health: null, points: null, dynamicUpstream: true,
  upstreamUrl: 'https://discovery-api.intern-ai.org.cn/v1',
  apiKeyEnv: 'INTERN_AI_API_KEY', passthroughAuth: true,
};
const upstreamDetail = [{
  id: 'intern-ai', name: 'Intern-AI', baseUrl: 'https://discovery-api.intern-ai.org.cn/v1',
  rules: ['intern-ai'], models: [{ id: 'm1' }], modelIds: ['m1'],
  concurrency: 2, timeoutMs: 300000, passthroughAuth: true, apiKeyEnv: 'INTERN_AI_API_KEY', hasKey: true,
}];
globalThis.fetch = async (url, opts = {}) => {
  const json = (obj) => ({ ok: true, status: 200, json: async () => obj })
  if (url === '/api/api-rules/accounts') return json({ routes: [route], proxy: { listening: true } })
  if (url === '/api/api-rules/upstreams') return json({ upstreams: upstreamDetail })
  return json({})
};

let cardRenderFn = null
const dicts = {}
const ctx = {
  effect: (fn) => fn(),
  locale: {
    register: (ns, dict) => { dicts[ns] = dict },
    bind: (ns) => (key, vars = {}) => {
      const d = dicts[ns] || {}
      const raw = (d.zh && d.zh[key] !== undefined) ? d.zh[key] : (d.en && d.en[key]) ?? key
      return String(raw).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m))
    },
  },
  slots: {
    inject: (name, cb) => { if (name === 'plugins.bundle.config') cb() },
    register: (meta, fn) => { if (meta && meta.name === 'plugins.bundle.config') cardRenderFn = fn; return fn },
  },
};
const require2 = (name) => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : undefined)
new Function('require', bundleSrc)(require2)
const recs = globalThis.window.__ModuleLoader__.records
if (recs.length < 1) throw new Error('no module registered')
recs[0].factory(require2).apply(ctx)
if (!cardRenderFn) throw new Error('card render fn not captured')

const flush = async () => {
  for (let k = 0; k < 40 && pending.length; k++) { const fns = pending.splice(0); for (const f of fns) if (typeof f === 'function') { try { await f() } catch {} } }
  await new Promise((r) => setTimeout(r, 5))
}
const render = () => { if (!hookList) hookList = []; hookIdx = 0; return cardRenderFn() }
let tree = render()
for (let i = 0; i < 20; i++) { await flush(); tree = render() }

function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  if (Array.isArray(node.children)) for (const c of node.children) walk(c, visit)
}
const findInputs = () => { const out = []; walk(tree, (n) => { if (n.type === 'input') out.push(n) }); return out }
const inputs0 = findInputs()
const keyInput0 = inputs0.find((n) => n.props.type === 'password' || n.props.type === undefined)
const baseInput0 = inputs0.find((n) => n.props.type === 'text')
if (!keyInput0 || !baseInput0) throw new Error('dynamic card inputs not rendered: ' + inputs0.map(n => String(n.props.type)).join(','))
if (keyInput0.props.value !== '') throw new Error('key input should start empty: ' + JSON.stringify(keyInput0.props.value))

// Focus enters inline-edit. Old code called upBegin(snap) with snap.id=undefined -> upEditing=false.
keyInput0.props.onFocus()
await flush(); tree = render()

// Type character by character, re-resolving the input after each render.
let typed = ''
for (const ch of 'sk-new-abc123') {
  const ki = findInputs().find((n) => n.props.type === 'password' || n.props.type === undefined)
  typed += ch
  ki.props.onChange({ target: { value: typed } })
  await flush(); tree = render()
}
const keyAfter = findInputs().find((n) => n.props.type === 'password' || n.props.type === undefined)
if (keyAfter.props.value !== 'sk-new-abc123') {
  throw new Error('KEY NOT VISIBLE after typing — value=' + JSON.stringify(keyAfter.props.value) + ' (bug: snap had no id so upEditing stayed false)')
}

// baseUrl text input must also show the typed draft after focus.
findInputs().find((n) => n.props.type === 'text').props.onFocus()
await flush(); tree = render()
findInputs().find((n) => n.props.type === 'text').props.onChange({ target: { value: 'https://new.example.com/v1' } })
await flush(); tree = render()
const baseAfter = findInputs().find((n) => n.props.type === 'text')
if (baseAfter.props.value !== 'https://new.example.com/v1') {
  throw new Error('BASE NOT VISIBLE after typing — value=' + JSON.stringify(baseAfter.props.value))
}

console.log('PASS: dynamic card inputs accept typing (snapshot has no id); apiKey value visible with mask; baseUrl editable')
process.exit(0)
