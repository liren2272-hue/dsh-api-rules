// Regression: dynamic-upstream card's apiKey input must write into upDraft
// (not the per-id drafts map), enable Save, and carry the new key in the POST.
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

const route = {
  id: 'intern-ai', label: 'Intern-AI', needsCredential: false, credentialKind: 'managed',
  configured: true, akHint: 'VTIH', skHint: '', baseUrl: '', authorizationHint: '',
  adminUrl: '', autoLaunched: false, updatedAt: null, models: 11,
  health: null, points: null, dynamicUpstream: true,
  upstreamUrl: 'https://discovery-api.intern-ai.org.cn/v1',
  apiKeyEnv: 'INTERN_AI_API_KEY', passthroughAuth: false,
};
const upstreamDetail = [{
  id: 'intern-ai', name: 'Intern-AI', baseUrl: 'https://discovery-api.intern-ai.org.cn/v1',
  rules: ['generic'], models: [{ id: 'model-a' }, { id: 'model-b' }], modelIds: ['model-a', 'model-b'],
  concurrency: 1, timeoutMs: 300000, passthroughAuth: false, apiKeyEnv: 'INTERN_AI_API_KEY', hasKey: true,
}];
const fetchCalls = []
let sawBody = null
globalThis.fetch = async (url, opts = {}) => {
  fetchCalls.push(url + ' ' + (opts.method || 'GET'))
  const json = (obj) => ({ ok: true, status: 200, json: async () => obj })
  if (url === '/api/api-rules/accounts') return json({ routes: [route], proxy: { listening: true } })
  if (url === '/api/api-rules/upstreams') {
    if (opts.method === 'POST') { sawBody = JSON.parse(opts.body); return json({ ok: true, synced: true }) }
    return json({ upstreams: upstreamDetail })
  }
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
const rec = globalThis.window.__ModuleLoader__.records
if (rec.length < 1) throw new Error('no module registered')
rec[0].factory(require2).apply(ctx)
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
const textOf = (n) => {
  let out = ''
  const rec = (x) => {
    if (typeof x === 'string') { out += x; return }
    if (x && typeof x === 'object' && Array.isArray(x.children)) for (const c of x.children) rec(c)
  };
  rec(n)
  return out.trim()
};
const findByTag = (pred) => { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n) }); return out }
const keyInput = findByTag((n) => n.type === 'input' && n.props.type === 'password')[0]
const saveBtn = findByTag((n) => n.type === 'button' && textOf(n) === '保存')[0]
if (!keyInput || !saveBtn) throw new Error('api key input / save button not rendered')
if (saveBtn.props.disabled !== true) throw new Error('save must start disabled with no key typed')

// Locate the upDraft slot by shape (the only {baseUrl, apiKey} state object).
const upDraftIdx = hookList.findIndex((s) => s && 'v' in s && s.v && typeof s.v === 'object' && Object.keys(s.v).length === 2 && 'baseUrl' in s.v && 'apiKey' in s.v)
if (upDraftIdx < 0) throw new Error('upDraft state slot not found')

// Real browsers fire focus before change: focus enters inline-edit mode (sets upEditId).
if (typeof keyInput.props.onFocus !== 'function') throw new Error('api key input must have onFocus')
keyInput.props.onFocus()
await flush(); tree = render()

// The bug: onChange wrote to setDraft(id, ...) instead of upDraft, so the key never landed.
const keyInput2 = findByTag((n) => n.type === 'input' && n.props.type === 'password')[0]
keyInput2.props.onChange({ target: { value: 'sk-new-tongji-key-123' } })
await flush()

if (hookList[upDraftIdx].v.apiKey !== 'sk-new-tongji-key-123') {
  throw new Error('api key did not reach upDraft: ' + JSON.stringify(hookList[upDraftIdx].v))
}

// Save reads upDraft at call time; any captured handler works after state updated.
tree = render()
const saveBtn2 = findByTag((n) => n.type === 'button' && textOf(n) === '保存')[0]
if (!saveBtn2) throw new Error('save button lost after rerender')
await saveBtn2.props.onClick()
for (let i = 0; i < 8; i++) await flush()
if (!sawBody) throw new Error('save did not POST /api/api-rules/upstreams')
if (sawBody.id !== 'intern-ai') throw new Error('POST id mismatch: ' + sawBody.id)
if (sawBody.apiKey !== 'sk-new-tongji-key-123') throw new Error('POST did not carry new key: ' + JSON.stringify(sawBody))
if (sawBody.apiKeyKeep !== false) throw new Error('apiKeyKeep must be false when a new key is supplied')
console.log('PASS: dynamic apiKey edit -> upDraft -> save -> POST carries new key')
process.exit(0)
