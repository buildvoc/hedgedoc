import { spawn } from 'node:child_process'

import { NextRequest } from 'next/server'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ROOT =
  process.env.MEMEX_HEDGEDOC_ROOT ?? '/data/projects/hedgedoc'
const PYTHON =
  process.env.MEMEX_PYTHON ?? 'python3'
// MEMEX_SESSION_A_UI_V1
const SCRIPT = `${ROOT}/memex/memex-prefix-session-a.py`

interface TrailRefreshRequest {
  action?: unknown
  previewHash?: unknown
  confirmation?: unknown
  bundles?: unknown
}

const normalizeBundles = (value: unknown): string[] => {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('bundles must be an array')
  const result: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') throw new Error('bundle names must be strings')
    const name = raw.trim()
    if (!name || name.length > 120 || /[\r\n\x00-\x1f]/.test(name)) {
      throw new Error('invalid bundle name')
    }
    if (!result.includes(name)) result.push(name)
    if (result.length > 128) throw new Error('at most 128 bundles may be selected')
  }
  return result
}

export async function POST(request: NextRequest) {
  let body: TrailRefreshRequest

  try {
    body = (await request.json()) as TrailRefreshRequest
  } catch {
    return new Response('Invalid JSON\n', { status: 400 })
  }

  const action =
    body.action === 'preview'
      ? 'preview'
      : body.action === 'apply'
        ? 'apply'
        : body.action === 'kv-status' || body.action === 'kv-load' || body.action === 'kv-save' || body.action === 'kv-amend' || body.action === 'kv-rebuild'
          ? body.action
          : ''

  if (!action) {
    return new Response('unsupported Trail or Session A action\n', { status: 400 })
  }

  let bundles: string[] = []
  try {
    bundles = normalizeBundles(body.bundles)
  } catch (error) {
    return new Response(
      `${error instanceof Error ? error.message : String(error)}\n`,
      { status: 400 }
    )
  }

  const previewHash =
    typeof body.previewHash === 'string'
      ? body.previewHash.trim().toLowerCase()
      : ''

  if (action === 'apply' && !/^[0-9a-f]{64}$/.test(previewHash)) {
    return new Response(
      'apply requires the previewHash returned by Generate LLM preview\n',
      { status: 400 }
    )
  }

  if (action === 'apply' && body.confirmation !== 'APPLY') {
    return new Response(
      'apply requires explicit confirmation value APPLY\n',
      { status: 400 }
    )
  }

  const args = [
    '-u',
    SCRIPT,
    '--action',
    action
  ]

  if (action === 'apply') {
    args.push('--preview-hash', previewHash, '--confirmation', 'APPLY')
  } else {
    for (const bundle of bundles) args.push('--bundle', bundle)
  }

  const encoder = new TextEncoder()

  let cancelChild: (() => void) | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      const child = spawn(PYTHON, args, {
        cwd: ROOT,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      const write = (value: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(value))
        } catch {
          closed = true
        }
      }

      child.stdout.on('data', (chunk) => write(String(chunk)))
      child.stderr.on('data', (chunk) => write(String(chunk)))

      child.on('error', (error) => {
        write(`FATAL: ${error.message}\n`)
      })

      child.on('close', (code) => {
        if (code !== 0) {
          write(`FATAL: trail refresh process exited with code ${code}\n`)
        }

        if (!closed) {
          closed = true
          try {
            controller.close()
          } catch {
            // Client disconnected.
          }
        }
      })

      const abort = () => {
        if (action !== 'apply' && child.exitCode === null) {
          child.kill('SIGTERM')
        }
      }

      cancelChild = abort
      request.signal.addEventListener('abort', abort, { once: true })
      if (request.signal.aborted) abort()
    },
    cancel() { cancelChild?.() }
  })

  return new Response(stream, {
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff'
    }
  })
}
