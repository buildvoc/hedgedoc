'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

type Page = { alias: string; title: string; pageType: string }
type BundleOption = { name: string; count: number }
type Relation = { topicAlias: string; entityAlias: string; rationale: string; approvedAt: string }
type Catalogue = {
  topics: Page[]
  entities: Page[]
  relations: Relation[]
  writeEnabled: boolean
  bundles?: BundleOption[]
  counts?: {
    sourceSummary: number
    entity: number
    topic: number
    comparison: number
    synthesis: number
    total: number
  }
  error?: string
}
type Group = { name: string; count: number; summaries: string[]; rawSources: string[] }
type Pair = { topic: string; entity: string; count: number; summaries: string[] }
// MEMEX_OKF_PREFIX_V1
type OkfKvStats = { saved: number; restored: number; prefixTokens: number; promptTokens: number }
type OkfKvRegistry = { prefixes: number; storedGiB: number; limitGiB: number }
type Job = {
  available: boolean
  kvEnabled?: boolean
  kvStats?: OkfKvStats
  kvRegistry?: OkfKvRegistry
  id?: string
  state?: 'running' | 'paused' | 'verifying' | 'ready' | 'applied'
  step?: number
  totalSteps?: number
  verified?: number
  reviews?: number
  rejectedCandidates?: number
  flaggedSummaries?: string[]
  sourceSummaries?: number
  wikiTopics?: number
  wikiEntities?: number
  model?: string
  bundles?: string[]
  generatedTopics?: Group[]
  generatedEntities?: Group[]
  navigationCandidates?: Pair[]
  ready?: boolean
  committed?: boolean
  sourceSummariesApplied?: number
  approved?: { summaries: number; topics: number; entities: number; cooccurrences: number; updatedAt: string | null }
}

type WikiPublish = {
  available: boolean
  id?: string
  state?: 'running' | 'paused' | 'completed'
  total?: number
  processed?: number
  created?: number
  skippedExisting?: number
  rejectedCount?: number
  rejected?: string[]
  indexSourceCount?: number
  minimumWaitSeconds?: number
  graphState?: 'pending' | 'created' | 'preserved'
  graphAlias?: string | null
}

export function MemexOkfTopicEntitySection({ onBusyChange }: { onBusyChange?: (busy: boolean) => void } = {}) {
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null)
  const [job, setJob] = useState<Job | null>(null)
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [kvEnabled, setKvEnabled] = useState(true)
  const [kvRegistry, setKvRegistry] = useState<OkfKvRegistry | null>(null)
  const [kvChecking, setKvChecking] = useState(false)
  useEffect(() => { onBusyChange?.(busy || kvChecking) }, [busy, kvChecking, onBusyChange])
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [filter, setFilter] = useState('')
  const stopRequested = useRef(false)
  const publishStop = useRef(false)
  const [wikiJob, setWikiJob] = useState<WikiPublish | null>(null)
  const [wikiConfirmation, setWikiConfirmation] = useState('')

  const [selectedBundles, setSelectedBundles] = useState<string[]>([])
  const bundleInitRef = useRef(false)

  const refreshCatalogue = useCallback(async () => {
    const response = await fetch('/memex-okf-topic-entity', { cache: 'no-store' })
    const body = (await response.json()) as Catalogue
    if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
    setCatalogue(body)
    const options = Array.isArray(body.bundles) ? body.bundles : []
    if (!bundleInitRef.current) {
      setSelectedBundles(options.map((item) => item.name))
      bundleInitRef.current = true
    } else {
      const known = new Set(options.map((item) => item.name))
      setSelectedBundles((current) => current.filter((name) => known.has(name)))
    }
  }, [])

  const [mergeFrom, setMergeFrom] = useState('')
  const [mergeTo, setMergeTo] = useState('')
  const mergeBundle = async () => {
    if (busy) return
    setBusy(true); setError(''); setMessage('')
    const from = mergeFrom, to = mergeTo.trim()
    const request = async (payload: Record<string, unknown>) => {
      const response = await fetch('/memex-wiki-maintain', {
        method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await response.json() as { error?: string; previewHash?: string; total?: number; batch?: string[]; merged?: number; remaining?: number; backup?: string }
      if (!response.ok) throw new Error(data.error ?? `Bundle operation HTTP ${response.status}`)
      return data
    }
    try {
      const preview = await request({ action: 'bundle-preview', from, to })
      if (!preview.previewHash || !preview.batch?.length) throw new Error('Invalid merge preview')
      const confirmation = window.prompt(`Merge ${from} into ${to}?\n${preview.total} remaining; this batch: ${preview.batch.length}\n${preview.batch.join('\n')}\nType MERGE to confirm.`)
      if (confirmation !== 'MERGE') { setMessage('Bundle merge cancelled.'); return }
      const result = await request({ action: 'bundle-merge', from, to, previewHash: preview.previewHash, confirmation })
      await refreshCatalogue()
      setMessage(`Bundle metadata updated: ${result.merged}; remaining: ${result.remaining}. Backup: ${result.backup}. ${result.remaining ? 'Repeat the merge.' : 'Merge complete. Reload /manage before further processing.'}`)
      if (result.remaining === 0) { setMergeFrom(''); setMergeTo('') }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  useEffect(() => { void refreshCatalogue().catch((e: unknown) => setError(String(e))) }, [refreshCatalogue])

  const call = useCallback(async (method: 'GET' | 'POST', payload?: Record<string, unknown>): Promise<Job> => {
    const response = await fetch('/memex-okf-topic-entity/refresh', {
      method, cache: 'no-store',
      headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    })
    const value = (await response.json()) as Job & { error?: string }
    if (!response.ok) {
      if (response.status === 429) {
        const wait = Math.max(5, Math.min(600, Number(response.headers.get('retry-after') ?? 300) || 300))
        const error = new Error(`HedgeDoc API rate-limited. Resume in ${wait}s; progress checkpointed.`) as Error & { retrySeconds?: number }
        error.retrySeconds = wait
        throw error
      }
      throw new Error(value.error ?? `HTTP ${response.status}`)
    }
    return value
  }, [])

  // Publishing is a separate, resumable, human-authorized phase. Unlike the
  // read-only LLM preview it creates only NEW derived Wiki Topic/Entity pages.
  const wikiCall = useCallback(async (method: 'GET' | 'POST', payload?: Record<string, unknown>): Promise<WikiPublish> => {
    const response = await fetch('/memex-okf-topic-entity/wiki-publish', {
      method, cache: 'no-store',
      headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    })
    const value = (await response.json()) as WikiPublish & { error?: string; retrySeconds?: number }
    if (!response.ok) {
      const error = new Error(value.error ?? `Wiki publication HTTP ${response.status}`) as Error & { retrySeconds?: number }
      if (response.status === 429) error.retrySeconds = Math.max(5,
        Math.min(600, value.retrySeconds ?? (Number(response.headers.get('retry-after') ?? 300) || 300)))
      throw error
    }
    return value
  }, [])

  const publishIterate = async (initial: WikiPublish) => {
    let current = initial
    while (current.state === 'running' || current.state === 'paused') {
      if (publishStop.current) {
        current = await wikiCall('POST', { action: 'pause', id: current.id })
        setWikiJob(current)
        setMessage('Wiki publication paused; completed pages and progress are saved.')
        return
      }
      const delay = current.minimumWaitSeconds ?? 0
      if (delay > 0) {
        setMessage(`Publishing derived Wiki pages: ${current.processed ?? 0}/${current.total ?? 0}. Next safe API batch in ${delay}s.`)
        for (let remaining = delay; remaining > 0 && !publishStop.current; remaining -= 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2, remaining) * 1000))
        }
        if (publishStop.current) continue
      }
      try {
        current = await wikiCall('POST', { action: 'step', id: current.id })
        setWikiJob(current)
      } catch (e) {
        const seconds = (e as { retrySeconds?: number }).retrySeconds
        if (!seconds) throw e
        setMessage(`HedgeDoc API 429: Wiki progress saved. Retrying in ${seconds}s.`)
        for (let remaining = seconds; remaining > 0 && !publishStop.current; remaining -= 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2, remaining) * 1000))
        }
      }
    }
    if (current.state === 'completed') {
      setMessage(`Wiki publication complete: ${current.created ?? 0} new Topic/Entity pages created; nodeBook graph: ${current.graphState ?? 'unknown'}; ${current.skippedExisting ?? 0} existing pages preserved. Check /memex-wiki.`)
      await refreshCatalogue()
    }
  }

  const publish = async (resume: boolean) => {
    setBusy(true); setError(''); setMessage(''); publishStop.current = false
    try {
      const initial = resume && wikiJob?.id
        ? wikiJob
        : await wikiCall('POST', { action: 'prepare', confirmation: 'APPLY' })
      setWikiJob(initial)
      setWikiConfirmation('')
      await publishIterate(initial)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      try { setWikiJob(await wikiCall('GET')) } catch { /* preserve checkpoint display */ }
    } finally { setBusy(false) }
  }

  const loadSaved = async () => {
    setBusy(true); setError(''); setMessage('')
    try {
      const [saved, publication] = await Promise.all([call('GET'), wikiCall('GET')])
      setJob(saved)
      setWikiJob(publication)
    }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const iterate = async (initial: Job) => {
    let current = initial
    while (current.state === 'running' || current.state === 'paused' || current.state === 'verifying') {
      if (stopRequested.current) {
        if (current.state !== 'verifying') current = await call('POST', { action: 'pause', id: current.id })
        setJob(current)
        setMessage('Paused. Reviewed source summaries are checkpointed; Resume continues from the last completed batch.')
        return
      }
      try {
        current = await call('POST', { action: 'step', id: current.id })
        setJob(current)
      } catch (e) {
        const seconds = (e as { retrySeconds?: number }).retrySeconds
        if (!seconds) throw e
        setMessage(`HedgeDoc API 429: waiting ${seconds}s; completed batches saved. Stop is available.`)
        for (let remaining = seconds; remaining > 0 && !stopRequested.current; remaining -= 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2, remaining) * 1000))
        }
      }
    }
    if (current.state === 'ready') setMessage('All source summaries reviewed and verified. Inspect generated concepts before Apply.')
  }

  const generate = async (resume: boolean) => {
    setBusy(true); setError(''); setMessage(''); setConfirmation('')
    stopRequested.current = false
    try {
      let initial = resume && job?.id ? job : null
      while (!initial && !stopRequested.current) {
        try {
          initial = await call('POST', { action: 'start', bundles: selectedBundles, kvEnabled })
        } catch (e) {
          const seconds = (e as { retrySeconds?: number }).retrySeconds
          if (!seconds) throw e
          setMessage(`Wiki catalogue API 429: waiting ${seconds}s before starting; Stop available.`)
          for (let remaining = seconds; remaining > 0 && !stopRequested.current; remaining -= 2) {
            await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2, remaining) * 1000))
          }
        }
      }
      if (!initial) { setMessage('Refresh stopped before starting.'); return }
      setJob(initial)
      await iterate(initial)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      try { setJob(await call('GET')) } catch { /* preserve the last checkpoint shown */ }
    } finally { setBusy(false) }
  }

  const apply = async () => {
    if (!job?.id || job.state !== 'ready' || confirmation !== 'APPLY') return
    setBusy(true); setError(''); setMessage('')
    try {
      const result = await call('POST', { action: 'apply', id: job.id, confirmation })
      setJob(result); setConfirmation('')
      setMessage(`OKF source index merged (${result.sourceSummariesApplied ?? 0} scoped summaries). Preparing Wiki Topic/Entity publication.`)
      const updated = await call('GET')
      setJob(updated)
      publishStop.current = false
      const publication = await wikiCall('POST', { action: 'prepare', confirmation: 'APPLY' })
      setWikiJob(publication)
      await publishIterate(publication)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }

  const title = (alias: string) =>
    [...(catalogue?.topics ?? []), ...(catalogue?.entities ?? [])]
      .find((p) => p.alias === alias)?.title ?? alias
  const topics = job?.generatedTopics ?? []
  const entities = job?.generatedEntities ?? []
  const pairs = job?.navigationCandidates ?? []
  const needle = filter.trim().toLocaleLowerCase()
  const visible = <T extends { name: string }>(groups: T[]) =>
    groups.filter((g) => !needle || g.name.toLocaleLowerCase().includes(needle)).slice(0, 100)
  const visiblePairs = pairs.filter((p) => !needle ||
    `${p.topic} ${p.entity}`.toLocaleLowerCase().includes(needle)).slice(0, 100)

  return (
    <section aria-label='Automated OKF source-summary refresh' style={{
      border: '1px solid var(--bs-border-color, #ced4da)', borderRadius: 8,
      padding: 16, marginTop: 18, marginBottom: 24,
    }}>
      <h2 style={{ fontSize: 24 }}>OKF source-summary refresh</h2>
      <p>Review <strong>source summaries in the selected OKF bundle(s)</strong> with sequential LLM calls to discover
        Topics and Entities across the full evidence catalogue — including new concepts missing
        from the existing Wiki. Preview is read-only. Apply saves the OKF index and publishes NEW
        derived Topic/Entity pages to the maintained Wiki in checkpointed batches. Existing Wiki pages,
        original notes, manually approved <code>associated_with</code> links and Trails remain unchanged.</p>
      <button type='button' onClick={() => void refreshCatalogue().catch((e: unknown) => setError(String(e)))}>
        Refresh Wiki catalogue
      </button>
      <div style={{ marginTop: 8 }}>
        {catalogue ? <>
          <strong>Maintained Wiki pages</strong><br />
          {catalogue.counts?.total ?? 0} derived pages<br />
          <strong>source-summary</strong>: {catalogue.counts?.sourceSummary ?? 0}{' · '}
          <strong>entity</strong>: {catalogue.counts?.entity ?? catalogue.entities.length}{' · '}
          <strong>topic</strong>: {catalogue.counts?.topic ?? catalogue.topics.length}{' · '}
          <strong>comparison</strong>: {catalogue.counts?.comparison ?? 0}{' · '}
          <strong>synthesis</strong>: {catalogue.counts?.synthesis ?? 0}
          <br />{catalogue.relations.length} separately approved Topic–Entity links
        </> : 'Loading Wiki catalogue…'}
      </div>
      {error && <p role='alert' style={{ color: '#b32d2e' }}>{error}</p>}
      {message && <p role='status'>{message}</p>}

      <div style={{ border: '1px solid #ddd', padding: 12, borderRadius: 6, marginTop: 12 }}>
        <h3 style={{ fontSize: 18 }}>Manage OKF bundles</h3>
        <p>Merge an existing bundle into another bundle, or rename it to a new canonical name. Only source-summary bundle metadata and Wiki catalogue assignments change. The old name is retained as a canonical alias for future ingestion. Stop all processing before merging.</p>
        <label>Source bundle{' '}
          <select value={mergeFrom} disabled={busy || !catalogue?.writeEnabled} onChange={(e) => setMergeFrom(e.target.value)}>
            <option value=''>Select bundle</option>
            {(catalogue?.bundles ?? []).map((b) => <option key={b.name} value={b.name}>{b.name} ({b.count})</option>)}
          </select>
        </label>{' '}
        <label>Canonical target{' '}
          <input value={mergeTo} list='memex-bundle-targets' disabled={busy || !catalogue?.writeEnabled} onChange={(e) => setMergeTo(e.target.value)} placeholder='Existing or new bundle name' />
        </label>
        <datalist id='memex-bundle-targets'>
          {(catalogue?.bundles ?? []).filter((b) => b.name !== mergeFrom).map((b) => <option key={b.name} value={b.name} />)}
        </datalist>{' '}
        <button type='button' disabled={busy || !catalogue?.writeEnabled || !mergeFrom || !mergeTo.trim() || mergeFrom === mergeTo.trim()}
          onClick={() => void mergeBundle()}>Preview and merge bundle</button>
        <p style={{ margin: '6px 0' }}>Up to four source summaries per confirmed batch. For larger bundles, repeat until remaining is zero. Afterwards reload /manage and rebuild the Trail Session A manifest for the new scope. Review changed summaries with OKF before applying a new index. No KV files are deleted.</p>
      </div>

      <div style={{ border: '1px solid #ddd', padding: 12, borderRadius: 6, marginTop: 12 }}>
        <h3 style={{ fontSize: 18 }}>Automated sequential source-summary review</h3>
        <p>Uses your signed-in HedgeDoc operator session and server-side Memex model settings.
          No browser token is required. KV mode classifies and checkpoints one summary at a time; standard mode keeps four-summary batches. After classification, a checkpointed verification pass checks unchanged source content before Apply.</p>
        <div style={{ border: '1px solid #ddd', padding: 10, borderRadius: 6 }}>
          <strong>OKF persistent KV (G5)</strong><br />
          <label><input type='checkbox' checked={kvEnabled} disabled={busy} onChange={(e) => setKvEnabled(e.target.checked)} /> Use permanent summary-prefix KV for new previews</label>{' '}
          <button type='button' disabled={busy || kvChecking} onClick={() => {
            setKvChecking(true); setError('')
            void call('POST', { action: 'kv-status' }).then((result) => {
              if (result.kvRegistry) setKvRegistry(result.kvRegistry)
            }).catch((e: unknown) => setError(String(e))).finally(() => setKvChecking(false))
          }}>KV status</button>
          <p style={{ margin: '6px 0' }}>Saved prefixes load automatically. New/changed summaries save new prefixes during preview. Resuming keeps the original preview mode. No separate Trail Session A manifest or automatic Apply.</p>
          {kvRegistry && <p>OKF prefixes: {kvRegistry.prefixes} · shared storage: {kvRegistry.storedGiB.toFixed(2)}/{kvRegistry.limitGiB.toFixed(2)} GiB</p>}
        </div>
        <div style={{ marginTop: 12, marginBottom: 12 }}>
          <label htmlFor='okf-source-refresh-bundles'><strong>OKF bundle scope</strong></label>
          <div style={{ margin: '6px 0', opacity: 0.78 }}>
            Select one or more bundles. Preview and verification review only those
            source summaries; Apply merges their classifications into the persistent
            OKF source index and preserves all out-of-scope classifications.
          </div>
          <select
            id='okf-source-refresh-bundles'
            multiple
            size={Math.min(10, Math.max(4, catalogue?.bundles?.length ?? 0))}
            disabled={busy || !(catalogue?.bundles?.length)}
            value={selectedBundles}
            onChange={(event) =>
              setSelectedBundles(
                [...event.currentTarget.selectedOptions].map((option) => option.value)
              )
            }
            style={{ minWidth: '360px', maxWidth: '100%', padding: 6 }}
          >
            {(catalogue?.bundles ?? []).map((bundle) => (
              <option key={bundle.name} value={bundle.name}>
                {bundle.name} ({bundle.count})
              </option>
            ))}
          </select>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            <button
              type='button'
              disabled={busy || !(catalogue?.bundles?.length)}
              onClick={() =>
                setSelectedBundles((catalogue?.bundles ?? []).map((item) => item.name))
              }
            >
              Select all bundles
            </button>
            <button
              type='button'
              disabled={busy || selectedBundles.length === 0}
              onClick={() => setSelectedBundles([])}
            >
              Clear
            </button>
            <span style={{ opacity: 0.75, alignSelf: 'center' }}>
              {selectedBundles.length}/{catalogue?.bundles?.length ?? 0} bundles selected
            </span>
          </div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
          <button type='button' disabled={busy || selectedBundles.length === 0} onClick={() => void generate(false)}>Generate sequential preview</button>
          <button type='button' disabled={busy || !job?.id ||
            (job.state !== 'paused' && job.state !== 'running' && job.state !== 'verifying')}
            onClick={() => void generate(true)}>Resume preview</button>
          <button type='button' disabled={!busy}
            onClick={() => { stopRequested.current = true; setMessage('Stopping after the current source batch or verification call…') }}>
            Stop preview
          </button>
          <button type='button' disabled={busy} onClick={() => void loadSaved()}>Load saved preview</button>
        </div>
        <p style={{ marginTop: 10 }}>OKF refresh terminal: {busy ? 'reviewing' : (job?.state ?? 'idle')}</p>
        <pre aria-live='polite' style={{ padding: 12, minHeight: 110, whiteSpace: 'pre-wrap',
          background: '#101010', color: '#f7f7f7', fontSize: 12, borderRadius: 4 }}>
          {job?.available
            ? `Source summaries reviewed: ${job.reviews ?? 0}/${job.sourceSummaries ?? 0}\n` +
              `Checkpoint batches: ${job.step ?? 0}/${job.totalSteps ?? 0}\n` +
              `KV mode: ${job.kvEnabled ? 'persistent OKF prefix' : 'standard'}\n` +
              (job.kvEnabled && job.kvStats ? `KV new saves: ${job.kvStats.saved} · existing restores: ${job.kvStats.restored}\n` +
                `Verified prefix tokens: ${job.kvStats.prefixTokens} / ${job.kvStats.promptTokens} total prompt tokens\n` : '') +
              `Source verification: ${job.verified ?? 0}/${job.sourceSummaries ?? 0}\n` +
              `Discovered Topics: ${topics.length}; Entities: ${entities.length}\n` +
              `Source-backed co-occurrence candidates: ${pairs.length}\n` +
              `Rejected unsupported LLM candidates: ${job.rejectedCandidates ?? 0} (from ${(job.flaggedSummaries ?? []).length} source summaries)\n` +
              `Maintained Wiki pages: ${catalogue?.counts?.total ?? 0} derived pages\n` +
              `source-summary: ${catalogue?.counts?.sourceSummary ?? 0} · entity: ${catalogue?.counts?.entity ?? job.wikiEntities ?? 0} · topic: ${catalogue?.counts?.topic ?? job.wikiTopics ?? 0} · comparison: ${catalogue?.counts?.comparison ?? 0} · synthesis: ${catalogue?.counts?.synthesis ?? 0}\n` +
              `Bundle scope: ${job.bundles?.length ? job.bundles.join(', ') : 'ALL'}\n` +
              `Model: ${job.model ?? '(unknown)'}\nState: ${job.state ?? 'unknown'}`
            : 'No source-summary refresh preview loaded.'}
        </pre>
      </div>

      {(job?.rejectedCandidates ?? 0) > 0 && <p role='status' style={{ color: '#945d00' }}>
        Unsupported or malformed model candidates were excluded; review the partial classification before Apply.
      </p>}
      {job?.available && (job.reviews ?? 0) > 0 && <div style={{ border: '1px solid #ddd', padding: 12, marginTop: 12 }}>
        <h3 style={{ fontSize: 18 }}>Source-grounded OKF preview — {job.state === 'applied' ? 'applied' : 'not yet applied'}</h3>
        <p>{job.reviews} source summaries classified. Discovered {topics.length} distinct Topic labels
          and {entities.length} named Entity labels, with {pairs.length} source-level co-occurrence candidates.
          These are <strong>not</strong> automatically verified semantic relations.</p>
        <label>Filter proposed concepts{' '}
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder='Search Topic or Entity' />
        </label>
        <div style={{ maxHeight: 460, overflowY: 'auto', marginTop: 12 }}>
          <h4>Topics ({topics.length})</h4>
          <ul>{visible(topics).map((item) => <li key={item.name}>
            <strong>{item.name}</strong> — {item.count} source summaries ·{' '}
            {item.summaries.slice(0, 3).map((alias) => <a key={alias} href={`/n/${alias}`} style={{ marginRight: 6 }}>{alias}</a>)}
          </li>)}</ul>
          <h4>Entities ({entities.length})</h4>
          <ul>{visible(entities).map((item) => <li key={item.name}>
            <strong>{item.name}</strong> — {item.count} source summaries ·{' '}
            {item.summaries.slice(0, 3).map((alias) => <a key={alias} href={`/n/${alias}`} style={{ marginRight: 6 }}>{alias}</a>)}
          </li>)}</ul>
          <h4>Topic → Entity co-occurrences ({pairs.length})</h4>
          <ul>{visiblePairs.map((p) => <li key={`${p.topic}\u0000${p.entity}`}>
            {p.topic} → {p.entity} — {p.count} source summaries ·{' '}
            {p.summaries.slice(0, 3).map((alias) => <a key={alias} href={`/n/${alias}`} style={{ marginRight: 6 }}>{alias}</a>)}
          </li>)}</ul>
        </div>
        {job.state === 'ready' && <div style={{ marginTop: 12 }}>
          <label>Type APPLY to save the navigation index and publish new Topic/Entity pages to /memex-wiki{' '}
            <input value={confirmation} onChange={(e) => setConfirmation(e.target.value)} />
          </label>{' '}
          <button type='button' disabled={busy || confirmation !== 'APPLY' || !job.ready ||
            !catalogue?.writeEnabled} onClick={() => void apply()}>Apply → memex-wiki</button>
          {!catalogue?.writeEnabled && <p>OKF navigation writes are disabled by the operator.</p>}
        </div>}
      </div>}

      {(job?.state === 'applied' || (job?.approved?.summaries ?? 0) > 0) &&
        <div style={{ border: '1px solid #ddd', padding: 12, borderRadius: 6, marginTop: 14 }}>
          <h3 style={{ fontSize: 18 }}>Apply persisted OKF results → memex-wiki</h3>
          <p>Creates source-grounded <strong>Topic</strong> and <strong>Entity</strong> Wiki pages for missing labels.
            Existing Wiki pages are skipped, never rewritten. All supporting canonical sources stay unchanged.
            Shared-source Topic/Entity links are explicitly labelled <strong>unapproved co-occurrences</strong>. A bounded nodeBook graph page is added to the Wiki index after publication completes.
            Publication is paced to avoid HedgeDoc API 429 and can be resumed after disconnects.</p>
          <pre aria-live='polite' style={{ whiteSpace: 'pre-wrap', padding: 10, background: '#101010', color: '#f7f7f7', borderRadius: 4 }}>
            {wikiJob?.available
              ? `Wiki publication: ${wikiJob.state}\nProcessed: ${wikiJob.processed ?? 0}/${wikiJob.total ?? 0}\nNew pages: ${wikiJob.created ?? 0}\nExisting preserved: ${wikiJob.skippedExisting ?? 0}\nUnpublished conflicts/invalid names: ${wikiJob.rejectedCount ?? 0}\nnodeBook index graph: ${wikiJob.graphState ?? 'pending'}`
              : 'Wiki publication has not started. Existing applied OKF index is available.'}
          </pre>
          {wikiJob?.graphAlias && <p><a href={`/n/${wikiJob.graphAlias}`}>Open index → nodeBook navigation graph</a> · <a href='http://192.168.1.142:8280/memex'>nodeBook workspace</a></p>}
          {wikiJob?.rejected?.length ? <details><summary>Publication exceptions ({wikiJob.rejectedCount})</summary>
            <ul>{wikiJob.rejected.map((text, i) => <li key={i}>{text}</li>)}</ul>
          </details> : null}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            {(!wikiJob?.available || wikiJob.state === 'completed') && <>
              <label>Type APPLY to publish new pages{' '}
                <input value={wikiConfirmation} onChange={(e) => setWikiConfirmation(e.target.value)} />
              </label>
              <button type='button' disabled={busy || wikiConfirmation !== 'APPLY' || !catalogue?.writeEnabled}
                onClick={() => void publish(false)}>Apply → memex-wiki</button>
            </>}
            {wikiJob?.available && (wikiJob.state === 'running' || wikiJob.state === 'paused') &&
              <button type='button' disabled={busy} onClick={() => void publish(true)}>Resume Wiki publication</button>}
            <button type='button' disabled={!busy} onClick={() => {
              publishStop.current = true
              setMessage('Stopping Wiki publication after this batch; progress is saved.')
            }}>Stop Wiki publication</button>
            <button type='button' disabled={busy} onClick={() => void wikiCall('GET')
              .then(setWikiJob).catch((e: unknown) => setError(String(e)))}>Load publication progress</button>
          </div>
        </div>}

      {job?.approved && <p style={{ marginTop: 14 }}>
        <strong>Persisted OKF source index:</strong> {job.approved.summaries} source summaries,
        {' '}{job.approved.topics} Topics, {job.approved.entities} Entities,
        {' '}{job.approved.cooccurrences} co-occurrence candidates
        {job.approved.updatedAt ? ` (updated ${job.approved.updatedAt})` : ''}.
      </p>}
      {catalogue && <div style={{ marginTop: 16 }}>
        <h3 style={{ fontSize: 18 }}>Separately approved Wiki Topic → Entity links</h3>
        {catalogue.relations.length ? <ul>{catalogue.relations.map((r) => <li key={`${r.topicAlias}:${r.entityAlias}`}>
          <a href={`/n/${r.topicAlias}`}>{title(r.topicAlias)}</a>{' → '}
          <a href={`/n/${r.entityAlias}`}>{title(r.entityAlias)}</a>{' — '}{r.rationale}
        </li>)}</ul> : <p>No individual Wiki Topic–Entity links approved yet.</p>}
      </div>}
    </section>
  )
}
