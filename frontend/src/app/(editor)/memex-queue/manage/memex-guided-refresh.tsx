'use client'

import { useEffect, useRef, useState } from 'react'

// MEMEX_GUIDED_AFTER_STEP4_V2_AUTO — automatic validated Apply; existing APIs and checkpoints.
const KEY = 'memex-guided-after-step4-v1'
const OKF = '/memex-okf-topic-entity/refresh'
const PUB = '/memex-okf-topic-entity/wiki-publish'
const TRAIL = '/memex-trail-refresh-api'

type Bundle = { name: string; count: number }
type Concept = { name: string; count: number; summaries: string[] }
type Job = {
  available?: boolean; id?: string; state?: string; bundles?: string[]; ready?: boolean;
  kvEnabled?: boolean; reviews?: number; verified?: number; sourceSummaries?: number;
  rejectedCandidates?: number; generatedTopics?: Concept[]; generatedEntities?: Concept[];
  navigationCandidates?: unknown[]; committed?: boolean;
}
type Publication = {
  available?: boolean; id?: string; state?: string; processed?: number; total?: number;
  minimumWaitSeconds?: number; created?: number; skippedExisting?: number;
  rejectedCount?: number; rejected?: string[]; graphState?: string;
}
type Phase = 'amend' | 'scope-confirm' | 'rebuild' | 'trail-preview' | 'trail-review' |
  'trail-applying' | 'okf-start' | 'okf-review' | 'okf-applying' | 'publish' | 'done'
type Flow = {
  version: 1; phase: Phase; trails: string[]; okf: string[];
  trailHash?: string; trailPlan?: string; okfId?: string;
  previousPublicationId?: string; publicationId?: string; report?: string;
}
type Props = { step4Running: boolean; pendingCount: number; step4Completed: number; manualRunning: boolean }
type ApiError = Error & { retrySeconds?: number }
class Stopped extends Error {}
const phases: Phase[] = ['amend', 'scope-confirm', 'rebuild', 'trail-preview', 'trail-review', 'trail-applying', 'okf-start', 'okf-review', 'okf-applying', 'publish', 'done']
const names = (xs: string[]) => [...new Set(xs)].sort()
const sameScope = (a: string[], b: string[]) => JSON.stringify(names(a)) === JSON.stringify(names(b))
const activeOkf = (s?: string) => s === 'running' || s === 'paused' || s === 'verifying'
const activePublication = (s?: string) => s === 'running' || s === 'paused'
const msg = (e: unknown) => e instanceof Error ? e.message : String(e)
const labels: Record<Phase, string> = {
  amend: 'Prepare only missing or changed Session A prefixes',
  'scope-confirm': 'Automatically update Session A scope',
  rebuild: 'Update Session A manifest (keep all KV files)',
  'trail-preview': 'Generate / resume Trail preview',
  'trail-review': 'Automatically apply verified Trail preview',
  'trail-applying': 'Trail Apply — verify if interrupted',
  'okf-start': 'Generate / resume OKF preview and verification',
  'okf-review': 'Automatically apply verified OKF preview',
  'okf-applying': 'Check OKF Apply result',
  publish: 'Publish missing Topic / Entity pages',
  done: 'Workflow complete',
}

export function readGuidedFlow(raw: string | null): Flow | null {
  if (!raw) return null
  const f = JSON.parse(raw) as Flow
  const scope = (xs: unknown): xs is string[] => Array.isArray(xs) && xs.length > 0 && xs.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 120)
  if (!f || f.version !== 1 || !phases.includes(f.phase) || !scope(f.trails) || !scope(f.okf)) throw new Error('Saved guided workflow is invalid. Use Advanced controls to inspect existing work before starting over.')
  return f
}

export function sessionSaved(log: string, allowMissing = false) {
  const m = log.match(/^SESSION A SAVED \| (\d+) existing \| (\d+) prepared \| (\d+) missing \| (\d+) indexed\s*$/m)
  if (!m) throw new Error('Session A did not return a saved-manifest confirmation.')
  const [, present, prepared, missing, total] = m.map(Number)
  if (total < 1 || present + prepared + missing !== total || (!allowMissing && missing !== 0)) throw new Error('Session A is incomplete. No Trail preview was started.')
  return { present, prepared, missing, total }
}

export function verifiedTrail(log: string) {
  const hash = log.match(/^PREVIEW_HASH:\s*([0-9a-f]{64})\s*$/m)?.[1]
  const coverage = log.match(/^SOURCES_REVIEWED:\s*(\d+)\/(\d+)\s*$/m)
  if (!hash || !coverage || Number(coverage[1]) < 2 || coverage[1] !== coverage[2] || !/^PREVIEW COMPLETE:/m.test(log)) throw new Error('Trail preview incomplete. Continue retries its checkpoint; Apply is not available.')
  const start = log.lastIndexOf('=== PROPOSED SCOPED TRAILS ===')
  return { hash, plan: (start >= 0 ? log.slice(start) : log).slice(-24000) }
}

export function completeOkf(j: Job, scope: string[]) {
  return !!j.id && j.state === 'ready' && j.ready === true && j.kvEnabled === true &&
    sameScope(j.bundles ?? [], scope) && (j.sourceSummaries ?? 0) > 0 &&
    j.reviews === j.sourceSummaries && j.verified === j.sourceSummaries
}

async function json<T>(path: string, payload?: Record<string, unknown>): Promise<T> {
  const response = await fetch(path, {
    cache: 'no-store', credentials: 'same-origin',
    ...(payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
  })
  const value = await response.json() as T & { error?: string; retrySeconds?: number }
  if (!response.ok) {
    const e = new Error(value.error ?? `HTTP ${response.status}: ${path}`) as ApiError
    if (response.status === 429) e.retrySeconds = Math.max(1, Math.min(600, Number(value.retrySeconds ?? response.headers.get('retry-after')) || 60))
    throw e
  }
  return value
}

export function MemexGuidedRefresh({ step4Running, pendingCount, step4Completed, manualRunning }: Props) {
  const [open, setOpen] = useState(false)
  const [flow, setFlow] = useState<Flow | null>(null)
  const flowRef = useRef<Flow | null>(null)
  const [bundles, setBundles] = useState<Bundle[]>([])
  const [trailScope, setTrailScope] = useState<string[]>([])
  const [okfScope, setOkfScope] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [status, setStatus] = useState('Step 4 must finish before guided refresh.')
  const [error, setError] = useState('')
  const [log, setLog] = useState('')
  const [job, setJob] = useState<Job | null>(null)
  const [publication, setPublication] = useState<Publication | null>(null)
  const stopped = useRef(false)
  const streamAbort = useRef<AbortController | null>(null)
  const seenStep4 = useRef(false)
  const dialog = useRef<HTMLDialogElement | null>(null)
  const terminal = useRef<HTMLPreElement | null>(null)

  const persist = (next: Flow) => {
    // Record phase BEFORE any Apply or publication request. If browser storage is
    // unavailable, fail closed rather than create an untracked mutation.
    localStorage.setItem(KEY, JSON.stringify(next))
    flowRef.current = next
    setFlow(next)
  }
  const update = (phase: Phase, fields: Partial<Flow> = {}) => {
    if (!flowRef.current) throw new Error('Guided workflow has not started.')
    persist({ ...flowRef.current, ...fields, phase })
  }
  const append = (s: string) => setLog((old) => (old + s).slice(-48000))
  const checkStop = () => { if (stopped.current) throw new Stopped('Paused by operator; existing server checkpoints are preserved.') }
  const wait = async (seconds: number) => {
    for (let left = seconds; left > 0; left -= 1) {
      checkStop()
      setStatus(`API pacing: ${left}s until the next checkpoint batch. Pause is available.`)
      await new Promise<void>((resolve) => setTimeout(resolve, 1000))
    }
    checkStop()
  }
  const retry = async <T,>(fn: () => Promise<T>): Promise<T> => {
    // Only retry HTTP 429 responses, never silently repeat a failed Apply.
    while (true) {
      checkStop()
      try { return await fn() }
      catch (e) {
        const seconds = (e as ApiError).retrySeconds
        if (!seconds) throw e
        await wait(seconds)
      }
    }
  }
  const preflight = async () => {
    const [p, q] = await Promise.all([
      json<{ running: boolean; progress?: { remaining?: number } | null }>('/memex-process'),
      json<{ pending: string[] }>('/memex-rerun-batch'),
    ])
    if (p.running !== false || (p.progress?.remaining ?? 0) > 0 || !Array.isArray(q.pending) || q.pending.length) throw new Error('Step 4 is not idle with an empty Pending queue. Finish Summary Creation first.')
  }
  const freshBundles = async () => {
    const c = await json<{ bundles?: Bundle[]; writeEnabled?: boolean }>('/memex-okf-topic-entity')
    const list = c.bundles ?? []
    if (!list.length) throw new Error('No Wiki source-summary bundles available.')
    if (!c.writeEnabled) throw new Error('OKF writes are disabled by the operator.')
    return list
  }
  const stream = async (action: string, scope: string[], hash?: string) => {
    checkStop()
    const ctrl = new AbortController()
    // The existing Trail API cancels read-only operations on disconnect, but
    // never abort an Apply request (server may already be writing).
    streamAbort.current = action === 'apply' ? null : ctrl
    let text = ''
    let fatal = ''
    try {
      const res = await fetch(TRAIL, {
        method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'apply' ? { action, previewHash: hash, confirmation: 'APPLY' } : { action, bundles: scope }),
      })
      if (!res.ok || !res.body) throw new Error(await res.text() || `Trail API HTTP ${res.status}`)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      const ingest = (chunk: string) => {
        append(chunk)
        text = (text + chunk).slice(-128000)
        const lines = (pending + chunk).split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) if (!fatal && /^FATAL:/.test(line)) fatal = line.replace(/^FATAL:\s*/, '')
      }
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) ingest(decoder.decode(value, { stream: true }))
      }
      ingest(decoder.decode() + '\n')
      if (action !== 'apply') checkStop()
      if (fatal) throw new Error(fatal)
      return text
    } catch (e) {
      if (action !== 'apply' && stopped.current) throw new Stopped('Paused; continue uses the existing checkpoint.')
      throw e
    } finally { streamAbort.current = null }
  }
  const show = async () => {
    setOpen(true); setLoading(true); setError('')
    try {
      const list = await freshBundles()
      setBundles(list)
      const saved = readGuidedFlow(localStorage.getItem(KEY))
      flowRef.current = saved; setFlow(saved)
      setTrailScope(saved && saved.phase !== 'done' ? saved.trails : list.map((b) => b.name))
      setOkfScope(saved && saved.phase !== 'done' ? saved.okf : list.map((b) => b.name))
      if (saved?.okfId && ['okf-start', 'okf-review', 'okf-applying', 'publish', 'done'].includes(saved.phase)) {
        const j = await json<Job>(OKF)
        if (j.id === saved.okfId) setJob(j)
      }
      if (saved?.phase === 'publish' || saved?.phase === 'done') setPublication(await json<Publication>(PUB))
      setStatus(saved ? labels[saved.phase] : 'Choose scopes, then Start. All current bundles are selected by default.')
    } catch (e) { setError(msg(e)) }
    finally { setLoading(false) }
  }

  // Open the next-step popup once a successful Step 4 run finishes in this page.
  // It does not start inference or apply anything without an operator action.
  useEffect(() => {
    if (step4Running) { seenStep4.current = true; return }
    if (seenStep4.current && pendingCount === 0 && step4Completed > 0 && !manualRunning) {
      seenStep4.current = false
      if (!open && !busyRef.current) void show()
    }
    // show uses fresh server state, not stale selected bundles.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step4Running, pendingCount, step4Completed, manualRunning, open])
  useEffect(() => {
    if (open && dialog.current && !dialog.current.open) dialog.current.showModal()
    if (!open && dialog.current?.open) dialog.current.close()
  }, [open])
  useEffect(() => { if (terminal.current) terminal.current.scrollTop = terminal.current.scrollHeight }, [log])

  const drive = async (startNew = false) => {
    if (busyRef.current || manualRunning || step4Running || pendingCount > 0) return
    busyRef.current = true; setBusy(true); stopped.current = false; setError('')
    try {
      await preflight()
      const live = await freshBundles()
      setBundles(live)
      if (startNew) {
        if (flowRef.current && flowRef.current.phase !== 'done') throw new Error('Resume the saved workflow, or abandon it explicitly first.')
        persist({ version: 1, phase: 'amend', trails: names(trailScope), okf: names(okfScope) })
        setLog(''); setJob(null); setPublication(null)
      }
      const f = flowRef.current
      if (!f) throw new Error('Start a guided workflow first.')
      if (!f.trails.length || !f.okf.length || [...f.trails, ...f.okf].some((x) => !live.some((b) => b.name === x))) throw new Error('Bundle scope changed. Inspect the saved workflow and current bundles before continuing.')
      let deferredRetries = 0
      let scopeRebuilds = 0
      while (true) {
        checkStop()
        const f = flowRef.current!
        setStatus(labels[f.phase]); append(`\n=== ${labels[f.phase]} ===\n`)
        switch (f.phase) {
          case 'amend': {
            let output: string
            try { output = await stream('kv-amend', f.trails) }
            catch (e) {
              if (/Bundle scope differs/i.test(msg(e)) && scopeRebuilds === 0) { update('scope-confirm'); break }
              throw e
            }
            const saved = sessionSaved(output)
            append(`Session A ready: ${saved.total} prefixes, ${saved.prepared} newly prepared. No separate Save or Load needed.\n`)
            update('trail-preview'); break
          }
          case 'scope-confirm':
            update('rebuild'); break
          case 'rebuild':
            scopeRebuilds++
            sessionSaved(await stream('kv-rebuild', f.trails), true)
            update('amend'); break
          case 'trail-preview': {
            let output: string
            try { output = await stream('preview', f.trails) }
            catch (e) {
              if (/Sequential review incomplete: \d+\/\d+; rerun Preview to retry \d+ deferred source\(s\)/i.test(msg(e)) && deferredRetries < 2) {
                deferredRetries++
                append(`Retrying deferred Trail reviews automatically (${deferredRetries}/2); completed reviews preserved.\n`)
                break
              }
              throw e
            }
            const preview = verifiedTrail(output)
            update('trail-review', { trailHash: preview.hash, trailPlan: preview.plan }); break
          }
          case 'trail-review': {
            await preflight()
            checkStop()
            if (!f.trailHash) throw new Error('Missing Trail preview hash.')
            update('trail-applying')
            setStatus('Automatically applying the verified Trail preview. Do not close during Apply.')
            const applied = await stream('apply', f.trails, f.trailHash)
            if (!/^APPLY COMPLETE\s*$/m.test(applied)) throw new Error('Trail Apply outcome not confirmed. Inspect Advanced controls/index before starting another workflow.')
            update('okf-start'); break
          }
          case 'trail-applying':
            throw new Error('Prior Trail Apply was interrupted or its outcome is unknown. Inspect the maintained Trails and server log manually; it will not be automatically repeated.')
          case 'okf-start': {
            await preflight()
            let j = await retry(() => json<Job>(OKF))
            const existing = await retry(() => json<Publication>(PUB))
            if (activePublication(existing.state)) throw new Error('A previous Wiki publication is unfinished. Resume it in Advanced controls, then Continue. Existing work was not overwritten.')
            if (f.okfId) {
              if (j.id !== f.okfId) throw new Error('Saved OKF checkpoint has changed. Inspect Advanced controls before continuing.')
            } else if (activeOkf(j.state) || j.state === 'ready') {
              if (!j.id || !sameScope(j.bundles ?? [], f.okf) || j.kvEnabled !== true) throw new Error('An outstanding OKF preview has another scope or mode. Finish it in Advanced controls; it has not been overwritten.')
              update('okf-start', { okfId: j.id })
            } else {
              j = await retry(() => json<Job>(OKF, { action: 'start', bundles: f.okf, kvEnabled: true }))
              if (!j.id) throw new Error('OKF start did not return a job ID.')
              update('okf-start', { okfId: j.id })
            }
            const id = j.id
            setJob(j)
            while (activeOkf(j.state)) {
              if (stopped.current) {
                if (j.state === 'running') setJob(await json<Job>(OKF, { action: 'pause', id }))
                throw new Stopped('OKF review paused; completed batches saved.')
              }
              setStatus(`OKF ${j.state}: ${j.reviews ?? 0}/${j.sourceSummaries ?? 0} reviewed, ${j.verified ?? 0} verified.`)
              j = await retry(() => json<Job>(OKF, { action: 'step', id }))
              if (j.id !== id) throw new Error('OKF job changed unexpectedly.')
              setJob(j)
            }
            if (!completeOkf(j, f.okf)) throw new Error('OKF preview not fully verified or expired. No Apply sent.')
            update('okf-review'); break
          }
          case 'okf-review': {
            await preflight()
            const j = await retry(() => json<Job>(OKF))
            if (j.id !== f.okfId || !completeOkf(j, f.okf)) throw new Error('OKF preview is no longer ready or does not match the saved scope. No Apply sent.')
            const previous = await retry(() => json<Publication>(PUB))
            if (activePublication(previous.state)) throw new Error('Finish the outstanding Wiki publication in Advanced controls before applying a new OKF index.')
            checkStop()
            update('okf-applying', { previousPublicationId: previous.id ?? '' })
            setStatus('Automatically applying verified OKF index. Publication will follow.')
            const result = await json<Job>(OKF, { action: 'apply', id: j.id, confirmation: 'APPLY' })
            if (result.committed !== true || result.state !== 'applied' || result.id !== j.id) throw new Error('OKF Apply not confirmed. Continue checks the persisted job before attempting anything else.')
            setJob(result); update('publish'); break
          }
          case 'okf-applying': {
            const j = await json<Job>(OKF)
            if (j.id !== f.okfId) throw new Error('OKF Apply outcome unknown: saved job ID changed.')
            setJob(j)
            if (j.state === 'applied') { update('publish'); break }
            if (completeOkf(j, f.okf)) { update('okf-review'); setStatus('OKF job is still ready. Continue / retry checkpoint to attempt Apply again.'); return }
            throw new Error('OKF Apply outcome unknown. Inspect persisted OKF state in Advanced controls.')
          }
          case 'publish': {
            const j = await retry(() => json<Job>(OKF))
            if (j.id !== f.okfId || j.state !== 'applied') throw new Error('Applied OKF job changed. Publication not started.')
            let p = await retry(() => json<Publication>(PUB))
            if (f.publicationId) {
              if (p.id !== f.publicationId) throw new Error('Saved publication checkpoint changed.')
            } else if (!p.id || p.id === f.previousPublicationId) {
              p = await retry(() => json<Publication>(PUB, { action: 'prepare', confirmation: 'APPLY' }))
              if (!p.id) throw new Error('Publication prepare did not return a job ID.')
              update('publish', { publicationId: p.id })
            } else if (activePublication(p.state)) {
              // Recover a prepare whose response was lost. Existing step endpoint
              // also checks the saved source-index revision before any write.
              update('publish', { publicationId: p.id })
            } else {
              throw new Error('A different completed publication appeared. Inspect it before starting another publication.')
            }
            const id = p.id
            setPublication(p)
            while (activePublication(p.state)) {
              if (stopped.current) {
                setPublication(await json<Publication>(PUB, { action: 'pause', id }))
                throw new Stopped('Wiki publication paused; completed pages and cursor saved.')
              }
              setStatus(`Wiki publication: ${p.processed ?? 0}/${p.total ?? 0}.`)
              if (p.minimumWaitSeconds) await wait(p.minimumWaitSeconds)
              p = await retry(() => json<Publication>(PUB, { action: 'step', id }))
              if (p.id !== id) throw new Error('Publication job changed unexpectedly.')
              setPublication(p)
            }
            if (p.state !== 'completed' || !Number.isInteger(p.total) || p.processed !== p.total) throw new Error('Publication incomplete. Continue resumes its cursor.')
            const report = `Publication complete: ${p.processed}/${p.total} candidates processed; ${p.created ?? 0} new pages; ${p.skippedExisting ?? 0} preserved; ${p.rejectedCount ?? 0} excluded; nodeBook graph: ${p.graphState ?? 'unknown'}. Existing pages/graph may be preserved rather than refreshed.`
            update('done', { report }); setStatus(report); return
          }
          case 'done': return
          default: throw new Error('Unexpected workflow phase. Inspect saved state.')
        }
      }
    } catch (e) {
      if (e instanceof Stopped) setStatus(e.message)
      else setError(msg(e))
    } finally { busyRef.current = false; setBusy(false) }
  }

  const close = () => { if (!busyRef.current) setOpen(false) }
  const pause = () => { stopped.current = true; streamAbort.current?.abort(); setStatus('Pausing at the next safe checkpoint…') }
  const abandon = () => {
    if (busyRef.current || !window.confirm('Forget only this browser workflow pointer? Server checkpoints, applied data and all KV files remain. Inspect unfinished jobs in Advanced controls before starting over.')) return
    try { localStorage.removeItem(KEY); flowRef.current = null; setFlow(null); setJob(null); setPublication(null); setError(''); setStatus('Browser workflow pointer cleared. Existing server jobs remain.'); setTrailScope(bundles.map((b) => b.name)); setOkfScope(bundles.map((b) => b.name)) }
    catch (e) { setError(msg(e)) }
  }
  const phase = flow?.phase
  const editable = !busy && !loading && (!flow || phase === 'done')
  const disabled = busy || loading || manualRunning || step4Running || pendingCount > 0
  const scopeSelect = (label: string, value: string[], change: (x: string[]) => void) => <div style={{ flex: '1 1 320px' }}>
    <label><strong>{label}</strong><br />
      <select multiple size={Math.min(10, Math.max(4, bundles.length))} disabled={!editable} value={value}
        style={{ width: '100%', maxWidth: 480 }} onChange={(e) => change([...e.currentTarget.selectedOptions].map((o) => o.value))}>
        {bundles.map((b) => <option key={b.name} value={b.name}>{b.name} ({b.count})</option>)}
      </select>
    </label><br />
    <button type='button' disabled={!editable} onClick={() => change(bundles.map((b) => b.name))}>Select all</button>{' '}
    <button type='button' disabled={!editable} onClick={() => change([])}>Clear</button>{' '}
    {value.length}/{bundles.length} selected
  </div>

  return <section style={{ border: '1px solid var(--bs-border-color, #ced4da)', borderRadius: 8, padding: 14, marginBottom: 16 }}>
    <strong>Guided refresh after Step 4</strong>
    <p style={{ margin: '6px 0' }}>Automatic refresh after Start: Amend Session A → Trail preview and validated Apply → OKF review and verified Apply → Wiki publication. Scope changes rebuild only the manifest. No routine Load or Save.</p>
    <button type='button' disabled={manualRunning || step4Running || pendingCount > 0} onClick={() => void show()}>Start / Continue workflow</button>{' '}
    {step4Running || pendingCount > 0 ? <span>Finish Step 4 first.</span> : <span>Manual controls remain under Advanced controls.</span>}
    <dialog ref={dialog} onCancel={(e) => { e.preventDefault(); close() }} style={{ width: 'min(960px, 94vw)', maxHeight: '90vh', overflow: 'auto', background: 'var(--bs-body-bg, #fff)', color: 'var(--bs-body-color, #212529)', border: '1px solid #888', borderRadius: 10, padding: 20 }} aria-labelledby='memex-guided-heading'>
      <h2 id='memex-guided-heading'>Memex guided workflow</h2>
      <p role='status'><strong>{status}</strong></p>
      {error && <p role='alert' style={{ color: 'var(--bs-danger, #b32d2e)' }}>{error}</p>}
      {loading ? <p>Reading current bundle catalogue and saved workflow…</p> : <>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
          {scopeSelect('Trail / Session A scope', trailScope, setTrailScope)}
          {scopeSelect('OKF source-summary scope', okfScope, setOkfScope)}
        </div>
        <p style={{ margin: '10px 0' }}>Use one /manage tab and keep it open while running. Start / Continue authorizes automatic scoped Trail and OKF writes and Wiki publication. Pause preserves checkpoints. Validation failures and uncertain writes stop the workflow. Scopes remain fixed during a run.</p>
        {phase === 'trail-review' && <><h3>Proposed Trails</h3><pre style={{ whiteSpace: 'pre-wrap', maxHeight: 250, overflow: 'auto' }}>{flow?.trailPlan}</pre></>}
        {job && <div style={{ margin: '10px 0' }}><strong>OKF: {job.reviews ?? 0}/{job.sourceSummaries ?? 0} reviewed · {job.verified ?? 0} verified</strong><br />
          Topics {job.generatedTopics?.length ?? 0} · Entities {job.generatedEntities?.length ?? 0} · rejected candidates {job.rejectedCandidates ?? 0}
          {phase === 'okf-review' && <details open><summary>Verified OKF concepts</summary><div style={{ maxHeight: 280, overflow: 'auto' }}>
            {([['Topics', job.generatedTopics], ['Entities', job.generatedEntities]] as const).map(([label, groups]) => <div key={label}><strong>{label}</strong><ul>{(groups ?? []).map((g) => <li key={g.name}>{g.name} ({g.count}){' '}{g.summaries.slice(0, 3).map((alias) => <a key={alias} href={`/n/${alias}`} target='_blank' rel='noreferrer' style={{ marginRight: 6 }}>{alias}</a>)}</li>)}</ul></div>)}
          </div></details>}
        </div>}
        {publication?.available && <p>Publication: {publication.processed ?? 0}/{publication.total ?? 0}, {publication.state} · {publication.rejectedCount ?? 0} exclusions.</p>}
        {!!publication?.rejected?.length && <details><summary>Publication exceptions</summary><ul>{publication.rejected.map((r, i) => <li key={i}>{r}</li>)}</ul></details>}
        {phase === 'done' && <p>{flow?.report}</p>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '12px 0' }}>
          {(!flow || phase === 'done') && <button type='button' disabled={disabled || !trailScope.length || !okfScope.length} onClick={() => void drive(true)}>Start guided refresh</button>}
          {flow && !['done', 'trail-applying'].includes(phase!) && <button type='button' disabled={disabled} onClick={() => void drive()}>Continue / retry checkpoint</button>}
          <button type='button' disabled={!busy || phase === 'trail-applying' || phase === 'okf-applying'} onClick={pause}>Pause / Stop</button>
          <button type='button' disabled={busy || loading} onClick={close}>Close</button>
          {flow && phase !== 'done' && <button type='button' disabled={busy || loading} onClick={abandon}>Forget guided pointer (advanced recovery)</button>}
        </div>
      </>}
      <pre ref={terminal} aria-live='polite' style={{ background: '#111', color: '#eee', padding: 10, maxHeight: 300, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{log || 'Operation log will appear here. Existing server checkpoint logs are unchanged.'}</pre>
    </dialog>
  </section>
}
