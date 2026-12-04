'use client'

import { useEffect, useRef, useState } from 'react'
import { MemexGuidedRefresh } from './memex-guided-refresh'

import { MemexOkfTopicEntitySection } from '../../../../components/memex/memex-okf-topic-entity-section'

// MEMEX_SESSION_A_UI_V1
type RefreshAction = 'preview' | 'apply' | 'kv-status' | 'kv-load' | 'kv-save' | 'kv-amend' | 'kv-rebuild'

type BundleOption = { name: string; count: number }
type BundleCatalogue = {
  bundles?: BundleOption[]
  error?: string
}

const panelStyle = {
  border: '1px solid var(--bs-border-color, #dee2e6)',
  borderRadius: '8px',
  marginBottom: '16px',
  padding: '16px'
} as const

const buttonStyle = {
  background: 'var(--bs-body-bg, #fff)',
  border: '1px solid var(--bs-border-color, #ced4da)',
  borderRadius: '6px',
  color: 'var(--bs-body-color, #212529)',
  cursor: 'pointer',
  padding: '7px 11px'
} as const

const dangerButtonStyle = {
  ...buttonStyle,
  borderColor: 'var(--bs-danger, #dc3545)'
} as const

type GuidedProps = { step4Running: boolean; pendingCount: number; step4Completed: number; parentBusy: boolean }

export const MemexTrailRefreshSections = ({ step4Running, pendingCount, step4Completed, parentBusy }: GuidedProps) => {
  const [manualOkfRunning, setManualOkfRunning] = useState(false)
  const [running, setRunning] = useState(false)
  const [mode, setMode] = useState<RefreshAction | ''>('')
  const [log, setLog] = useState('')
  const [previewHash, setPreviewHash] = useState('')
  const [trailCount, setTrailCount] = useState(0)
  const [coverage, setCoverage] = useState(0)
  const [confirmation, setConfirmation] = useState('')
  const [error, setError] = useState('')
  const abortRef = useRef<AbortController | null>(null)
  const terminalRef = useRef<HTMLPreElement | null>(null)

  const [bundleOptions, setBundleOptions] = useState<BundleOption[]>([])
  const [selectedBundles, setSelectedBundles] = useState<string[]>([])
  const [bundleError, setBundleError] = useState('')
  const bundleInitRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const response = await fetch('/memex-okf-topic-entity', { cache: 'no-store' })
        const body = (await response.json()) as BundleCatalogue
        if (!response.ok) throw new Error(body.error ?? `Bundle catalogue HTTP ${response.status}`)
        if (cancelled) return
        const options = Array.isArray(body.bundles) ? body.bundles : []
        setBundleOptions(options)
        if (!bundleInitRef.current) {
          setSelectedBundles(options.map((item) => item.name))
          bundleInitRef.current = true
        } else {
          const known = new Set(options.map((item) => item.name))
          setSelectedBundles((current) => current.filter((name) => known.has(name)))
        }
      } catch (caught) {
        if (!cancelled) setBundleError(caught instanceof Error ? caught.message : String(caught))
      }
    })()
    return () => { cancelled = true }
  }, [])

  const changeBundleScope = (values: string[]) => {
    setSelectedBundles(values)
    setPreviewHash('')
    setConfirmation('')
  }

  const run = async (action: RefreshAction) => {
    if (running) return

    if (action === 'apply') {
      if (!previewHash) {
        setError('Generate a preview first.')
        return
      }
      if (confirmation !== 'APPLY') {
        setError('Type APPLY to confirm trail replacement.')
        return
      }
    }

    const controller = new AbortController()
    abortRef.current = controller
    setRunning(true)
    setMode(action)
    setLog('')
    setError('')

    let fullLog = ''

    try {
      const response = await fetch('/memex-trail-refresh-api', {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          previewHash: action === 'apply' ? previewHash : undefined,
          confirmation: action === 'apply' ? confirmation : undefined,
          bundles: action !== 'apply' ? selectedBundles : undefined
        })
      })

      if (!response.ok || !response.body) {
        const detail = await response.text()
        throw new Error(detail || `Trail refresh HTTP ${response.status}`)
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue

        const chunk = decoder.decode(value, { stream: true })
        fullLog += chunk
        setLog((current) => current + chunk)
        window.requestAnimationFrame(() => {
          if (terminalRef.current) {
            terminalRef.current.scrollTop = terminalRef.current.scrollHeight
          }
        })
      }

      const tail = decoder.decode()
      if (tail) {
        fullLog += tail
        setLog((current) => current + tail)
      }

      const fatal = fullLog.match(/^FATAL:\s*(.+)$/m)?.[1]
      if (fatal) {
        setError(fatal)
        return
      }

      if (action === 'preview') {
        const hash =
          fullLog.match(/^PREVIEW_HASH:\s*([0-9a-f]{64})$/m)?.[1] ?? ''
        const nextTrailCount = Number(
          fullLog.match(/^TRAIL_COUNT:\s*(\d+)$/m)?.[1] ?? '0'
        )
        const nextCoverage = Number(
          fullLog.match(/^SOURCE_COVERAGE:\s*(\d+)$/m)?.[1] ?? '0'
        )

        if (!hash) {
          throw new Error('Preview completed without a preview hash.')
        }

        setPreviewHash(hash)
        setTrailCount(nextTrailCount)
        setCoverage(nextCoverage)
        setConfirmation('')
      } else if (/^APPLY COMPLETE$/m.test(fullLog)) {
        setPreviewHash('')
        setConfirmation('')
      }
    } catch (caught) {
      if (controller.signal.aborted && action !== 'apply') {
        setLog((current) =>
          `${current}${current.endsWith('\n') || !current ? '' : '\n'}OPERATION STOPPED BY USER\n`
        )
      } else {
        setError(caught instanceof Error ? caught.message : String(caught))
      }
    } finally {
      abortRef.current = null
      setRunning(false)
      setMode('')
    }
  }

  return (
    <>
      <header
        id='trail-wiki-refresh'
        style={{ marginBottom: '20px', scrollMarginTop: '24px' }}
      >
        <h2 style={{ marginBottom: '8px' }}>5. Memex Trail refresh</h2>
        <p style={{ margin: 0 }}>
          Regenerate system trails from user-selected OKF bundle scopes with the configured LLM.
        </p>
      </header>

      <MemexGuidedRefresh step4Running={step4Running} pendingCount={pendingCount}
        step4Completed={step4Completed} manualRunning={running || manualOkfRunning || parentBusy} />
      <details style={{ marginBottom: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600, marginBottom: 12 }}>Advanced controls — manual Trail, Session A, OKF and bundle management</summary>
      <section style={panelStyle}>
        <h2 style={{ marginTop: 0 }}>Objective</h2>
        <p style={{ marginBottom: 0 }}>
          Preview reviews every indexed source sequentially, one source content per LLM
          call, and persists progress so an interrupted run can resume. After all sources
          are reviewed it consolidates candidate trails and stores the exact proposal.
          Apply requires the preview hash and confirmation, snapshots current local and
          HedgeDoc index state, then replaces only the <code>## Trails</code> section.
          Sources and user-created trails are untouched.
        </p>
      </section>

      <section style={panelStyle}>
        <div style={{ marginBottom: '14px' }}>
          <label htmlFor='trail-refresh-bundles'><strong>OKF bundle scope</strong></label>
          <div style={{ margin: '6px 0', opacity: 0.78 }}>
            Select one or more bundles. Only sources in those bundles are reviewed.
            Existing trails containing any out-of-scope source are preserved.
          </div>
          <select
            id='trail-refresh-bundles'
            multiple
            size={Math.min(10, Math.max(4, bundleOptions.length))}
            disabled={running || bundleOptions.length === 0}
            value={selectedBundles}
            onChange={(event) =>
              changeBundleScope(
                [...event.currentTarget.selectedOptions].map((option) => option.value)
              )
            }
            style={{ minWidth: '360px', maxWidth: '100%', padding: '6px' }}
          >
            {bundleOptions.map((bundle) => (
              <option key={bundle.name} value={bundle.name}>
                {bundle.name} ({bundle.count})
              </option>
            ))}
          </select>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '8px' }}>
            <button
              type='button'
              style={buttonStyle}
              disabled={running || bundleOptions.length === 0}
              onClick={() => changeBundleScope(bundleOptions.map((item) => item.name))}
            >
              Select all bundles
            </button>
            <button
              type='button'
              style={buttonStyle}
              disabled={running || selectedBundles.length === 0}
              onClick={() => changeBundleScope([])}
            >
              Clear
            </button>
            <span style={{ opacity: 0.75, alignSelf: 'center' }}>
              {selectedBundles.length}/{bundleOptions.length} bundles selected
            </span>
          </div>
          {bundleError ? (
            <p role='alert' style={{ color: 'var(--bs-danger, #dc3545)' }}>{bundleError}</p>
          ) : null}
        </div>
        <div style={{ ...panelStyle, marginTop: '12px', padding: '12px' }}>
          <strong>Persistent KV session A (G5)</strong>
          <p style={{ margin: '6px 0', opacity: 0.8 }}>
            Load verifies the saved session; document prefixes restore on demand. Amend prepares only
            missing or changed indexed document prefixes. Save records the current scope. Rebuild
            refreshes the manifest without deleting KV files. These controls do not Apply Trails.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            <button type='button' style={buttonStyle} disabled={running} onClick={() => void run('kv-status')}>Session status</button>
            <button type='button' style={buttonStyle} disabled={running} onClick={() => void run('kv-load')}>Load session A</button>
            <button type='button' style={{ ...buttonStyle, fontWeight: 600 }} disabled={running || selectedBundles.length === 0} onClick={() => void run('kv-amend')}>Amend session A</button>
            <button type='button' style={buttonStyle} disabled={running || selectedBundles.length === 0} onClick={() => void run('kv-save')}>Save session A</button>
            <button type='button' style={buttonStyle} disabled={running || selectedBundles.length === 0} onClick={() => {
              if (window.confirm('Rebuild the Session A manifest for the selected scope? Existing KV files will be retained.')) void run('kv-rebuild')
            }}>Rebuild manifest</button>
          </div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
          <button
            type='button'
            style={{ ...buttonStyle, fontWeight: 600 }}
            disabled={running || bundleOptions.length === 0 || selectedBundles.length === 0}
            onClick={() => void run('preview')}
          >
            {running && mode === 'preview' ? 'Reviewing sources…' : 'Generate sequential preview'}
          </button>

          <button
            type='button'
            style={dangerButtonStyle}
            disabled={running || !previewHash || confirmation !== 'APPLY'}
            onClick={() => void run('apply')}
          >
            {running && mode === 'apply' ? 'Applying…' : 'Apply trail refresh'}
          </button>

          <button
            type='button'
            style={buttonStyle}
            disabled={!running || mode === 'apply'}
            onClick={() => abortRef.current?.abort()}
          >
            Stop operation
          </button>
        </div>

        <div
          style={{
            alignItems: 'center',
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            marginTop: '12px'
          }}
        >
          <label htmlFor='trail-refresh-confirmation'>Confirmation</label>
          <input
            id='trail-refresh-confirmation'
            value={confirmation}
            disabled={running || !previewHash}
            placeholder='Type APPLY'
            onChange={(event) => setConfirmation(event.target.value)}
            style={{ minWidth: '180px', padding: '6px 8px' }}
          />
          <span style={{ opacity: 0.75 }}>
            {previewHash
              ? `${trailCount} trails · ${coverage} unique source members`
              : 'Generate preview before apply'}
          </span>
        </div>

        {error ? (
          <p role='alert' style={{ color: 'var(--bs-danger, #dc3545)' }}>
            {error}
          </p>
        ) : null}

        <div style={{ margin: '14px 0 8px' }}>
          <strong>Trail refresh terminal</strong>
          <span style={{ marginLeft: '8px', opacity: 0.7 }}>
            {running ? mode : 'idle'}
          </span>
        </div>

        <pre
          ref={terminalRef}
          aria-live='polite'
          style={{
            background: '#111',
            borderRadius: '6px',
            color: '#eee',
            fontFamily:
              'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
            fontSize: '12px',
            lineHeight: 1.45,
            margin: 0,
            maxHeight: '560px',
            minHeight: '220px',
            overflow: 'auto',
            padding: '12px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word'
          }}
        >
          {log || 'No Trail or Session A operation has been started.'}
        </pre>
      </section>

      <MemexOkfTopicEntitySection onBusyChange={setManualOkfRunning} />
      </details>
    </>
  )
}
