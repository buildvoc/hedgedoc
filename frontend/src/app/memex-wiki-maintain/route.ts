import { createHash, randomBytes } from 'node:crypto'
import { readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { authorizedOkfOperator, okfRelationsWriteEnabled } from '../memex-okf-topic-entity/_auth'
import { NextRequest, NextResponse } from 'next/server'

import { readMemexApiToken } from '../memex-revisions/_proxy'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const HEDGEDOC_NOTES_API =
  process.env.MEMEX_HEDGEDOC_API_BASE ?? 'http://127.0.0.1:3100/api/v2/notes'
const HEDGEDOC_PUBLIC_BASE =
  process.env.MEMEX_HEDGEDOC_PUBLIC_BASE_URL ?? 'http://192.168.1.142:8180'
const WIKI_INDEX_ALIAS = process.env.MEMEX_WIKI_INDEX_ALIAS ?? 'memex-wiki-index'

const PAGE_TYPES = new Set([
  'source-summary',
  'entity',
  'topic',
  'comparison',
  'synthesis',
])

interface WikiIndexEntry {
  alias: string
  pageType: string
  title: string
  description: string
  okfBundle?: string
}

// Short-lived, single-flight read cache shared by Wiki Query and Conversation.
// POST always reads HedgeDoc directly and invalidates this cache on any write.
const WIKI_READ_CACHE_TTL_MS = Math.max(
  1000,
  Math.min(60000, Number(process.env.MEMEX_WIKI_READ_CACHE_TTL_MS ?? '30000') || 30000),
)
const WIKI_READ_CACHE_STALE_429_MS = Math.max(
  WIKI_READ_CACHE_TTL_MS,
  Math.min(180000, Number(process.env.MEMEX_WIKI_READ_CACHE_STALE_429_MS ?? '90000') || 90000),
)
const WIKI_READ_PAGE_CACHE_MAX = 64

type TimedValue<T> = { value: T; storedAt: number }
type WikiCatalogueSnapshot = { pages: WikiIndexEntry[] }

let wikiCacheGeneration = 0
let wikiCatalogueCache: TimedValue<WikiCatalogueSnapshot> | null = null
let wikiCataloguePending: Promise<WikiCatalogueSnapshot> | null = null
const wikiPageCache = new Map<string, TimedValue<string>>()
const wikiPagePending = new Map<string, Promise<string>>()

const isRateLimited = (error: unknown): boolean =>
  error instanceof Error && /failed \(429\)/.test(error.message)

const invalidateWikiReadCache = (): void => {
  wikiCacheGeneration += 1
  wikiCatalogueCache = null
  wikiCataloguePending = null
  wikiPageCache.clear()
  wikiPagePending.clear()
}


interface WikiPageMutation {
  alias?: unknown
  pageType?: unknown
  title?: unknown
  description?: unknown
  tags?: unknown
  sourceAliases?: unknown
  okfBundle?: unknown
  sourcePages?: unknown
  sourceAnchor?: unknown
  benchmarkGoldGeneratorModel?: unknown
  body?: unknown
  expectedCurrentHash?: unknown
  expectMissing?: unknown
}

interface WikiMutationRequest {
  action?: unknown
  from?: unknown
  to?: unknown
  confirmation?: unknown
  previewHash?: unknown
  dryRun?: unknown
  provenance?: unknown
  pages?: unknown
}

const yamlQuote = (value: string): string =>
  JSON.stringify(value.replace(/\r?\n/g, ' ').trim())

const normalizeAlias = (value: unknown): string => {
  if (typeof value !== 'string') return ''
  const alias = value.trim()
  return /^[A-Za-z0-9_-]{1,160}$/.test(alias) ? alias : ''
}

const markdownHash = (markdown: string): string =>
  createHash('sha256').update(markdown.trim(), 'utf8').digest('hex')

const normalizeExpectedHash = (value: unknown): string => {
  if (value === undefined) return ''
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value.trim())) {
    throw new Error('expectedCurrentHash must be a SHA-256 hex digest')
  }
  return value.trim().toLowerCase()
}

const slugifyWikiTitle = (value: string): string => {
  const slug = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96)
  return slug || 'page'
}

const derivedAlias = (pageType: string, title: string): string =>
  `memex-wiki-${pageType}-${slugifyWikiTitle(title)}`.slice(0, 160)

const deterministicSourceSummaryAlias = (sourceAlias: string): string => {
  const candidate = `memex-wiki-source-summary-${sourceAlias}`
  if (candidate.length <= 160) return candidate
  const digest = createHash('sha256').update(sourceAlias, 'utf8').digest('hex').slice(0, 12)
  return `${candidate.slice(0, 147)}-${digest}`
}

const cleanText = (
  value: unknown,
  field: string,
  maximum: number,
  required = true,
): string => {
  if (typeof value !== 'string') {
    if (!required) return ''
    throw new Error(`${field} is required`)
  }

  const text = value.trim()
  if (!text && required) throw new Error(`${field} is required`)
  if (text.length > maximum) {
    throw new Error(`${field} must be ${maximum} characters or fewer`)
  }
  return text
}

const normalizePageType = (value: unknown): string => {
  const pageType = cleanText(value, 'pageType', 40)
  if (!PAGE_TYPES.has(pageType)) {
    throw new Error(`Unsupported pageType: ${pageType}`)
  }
  return pageType
}

const normalizeTags = (value: unknown, pageType: string): string[] => {
  const requested = Array.isArray(value)
    ? value
        .filter((tag): tag is string => typeof tag === 'string')
        .map((tag) => tag.trim().toLowerCase())
        .filter((tag) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(tag))
    : []

  return [...new Set(['memex-wiki', `memex-${pageType}`, ...requested])].slice(0, 20)
}

const normalizeSourceAliases = (value: unknown): string[] => {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('sourceAliases must be an array')

  const aliases = value.map((alias) => normalizeAlias(alias))
  if (aliases.some((alias) => !alias)) {
    throw new Error('sourceAliases contains an invalid HedgeDoc alias')
  }
  const derivedAliases = aliases.filter((alias) => alias.startsWith('memex-wiki-'))
  if (derivedAliases.length > 0) {
    throw new Error(
      `sourceAliases must reference raw HedgeDoc evidence, not derived wiki pages: ${derivedAliases.join(', ')}`,
    )
  }

  return [...new Set(aliases)].slice(0, 100)
}

const normalizeBody = (value: unknown, title: string): string => {
  const body = cleanText(value, 'body', 60000)
  if (body.startsWith('---\n') || body.startsWith('---\r\n')) {
    throw new Error('body must not include YAML frontmatter')
  }

  return /^#\s+/m.test(body) ? body : `# ${title}\n\n${body}`
}

const normalizeSourcePages = (value: unknown, pageType: string): number[] => {
  if (value === undefined) return []
  if (pageType !== 'source-summary') {
    throw new Error('sourcePages is supported only for source-summary pages')
  }
  if (!Array.isArray(value)) throw new Error('sourcePages must be an array')

  const pages = value.map((page) => {
    if (typeof page !== 'number' || !Number.isInteger(page) || page <= 0 || page > 100000) {
      throw new Error('sourcePages must contain positive integer page numbers')
    }
    return page
  })

  return [...new Set(pages)].sort((left, right) => left - right)
}

const normalizeSourceAnchor = (value: unknown, pageType: string): string => {
  if (value === undefined || value === '') return ''
  if (pageType !== 'source-summary') {
    throw new Error('sourceAnchor is supported only for source-summary pages')
  }
  const anchor = cleanText(value, 'sourceAnchor', 160)
  if (!/^[a-z0-9][a-z0-9-]*$/.test(anchor)) {
    throw new Error('sourceAnchor must be a HedgeDoc heading slug')
  }
  return anchor
}

const normalizeBenchmarkGoldGeneratorModel = (
  value: unknown,
  pageType: string,
): string => {
  if (value === undefined || value === '') return ''
  if (pageType !== 'source-summary') {
    throw new Error('benchmarkGoldGeneratorModel is supported only for source-summary pages')
  }
  return cleanText(value, 'benchmarkGoldGeneratorModel', 500)
}

const normalizeOkfBundle = (
  value: unknown,
  pageType: string,
): string => {
  if (value === undefined || value === '') return ''
  if (pageType !== 'source-summary') {
    throw new Error('okfBundle is supported only for source-summary pages')
  }

  const bundle = cleanText(value, 'okfBundle', 120)
  if (
    ['bundle 1', 'bundle 2', 'general', 'misc', 'miscellaneous', 'other', 'unassigned']
      .includes(bundle.toLocaleLowerCase())
  ) {
    throw new Error('okfBundle must name a specific knowledge domain')
  }
  return bundle
}

const apiHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
})

const fetchNote = async (
  alias: string,
  token: string,
  allowMissing = false,
): Promise<string | null> => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(
      `${HEDGEDOC_NOTES_API}/${encodeURIComponent(alias)}/content`,
      {
        cache: 'no-store',
        headers: apiHeaders(token),
      },
    )
    if (allowMissing && response.status === 404) return null
    if (response.ok) return response.text()
    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after')
      const seconds = retryAfter === null ? NaN : Number(retryAfter)
      if (attempt === 0 && Number.isFinite(seconds) && seconds >= 0 && seconds <= 60) {
        await new Promise<void>((resolve) => setTimeout(resolve, seconds * 1000 + 250))
        continue
      }
      throw new Error(
        `HedgeDoc GET ${alias} failed (429)` +
        (retryAfter ? `; Retry-After: ${retryAfter}` : ''),
      )
    }
    throw new Error(`HedgeDoc GET ${alias} failed (${response.status})`)
  }
  throw new Error(`HedgeDoc GET ${alias} failed (429)`)
}

const putNote = async (
  alias: string,
  markdown: string,
  token: string,
  expectedHash: string,
): Promise<void> => {
  const response = await fetch(
    `${HEDGEDOC_NOTES_API}/${encodeURIComponent(alias)}`,
    {
      method: 'PUT',
      cache: 'no-store',
      headers: {
        ...apiHeaders(token),
        'Content-Type': 'text/markdown',
        'X-Expected-Content-Sha256': expectedHash,
      },
      body: markdown,
    },
  )

  if (response.status === 412) {
    throw new Error(`Stale preview: ${alias} changed during commit`)
  }
  if (!response.ok) {
    const detail = await response.text()
    throw new Error(
      `HedgeDoc PUT ${alias} failed (${response.status})` +
        (detail ? `: ${detail.slice(0, 200)}` : ''),
    )
  }
}

const createNamedNote = async (
  alias: string,
  markdown: string,
  token: string,
): Promise<void> => {
  const response = await fetch(
    `${HEDGEDOC_NOTES_API}/${encodeURIComponent(alias)}`,
    {
      method: 'POST',
      cache: 'no-store',
      headers: {
        ...apiHeaders(token),
        'Content-Type': 'text/markdown',
      },
      body: markdown,
    },
  )

  if (!response.ok) {
    const detail = await response.text()
    throw new Error(
      `HedgeDoc POST ${alias} failed (${response.status})` +
        (detail ? `: ${detail.slice(0, 200)}` : ''),
    )
  }

  const note = (await response.json()) as {
    metadata?: { primaryAlias?: unknown }
  }
  const createdAlias = normalizeAlias(note.metadata?.primaryAlias)
  if (createdAlias !== alias) {
    throw new Error(
      `Created named HedgeDoc returned unexpected alias: ${createdAlias || 'missing'}`,
    )
  }
}

const parseWikiIndex = (markdown: string | null): WikiIndexEntry[] => {
  if (!markdown) return []
  const entries: WikiIndexEntry[] = []

  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(
      /^- \[([^\]]+)\]\([^)]*\/n\/([^/?#)]+)\) — `([^`]+)` — (.+)$/,
    )
    if (!match) continue

    const alias = normalizeAlias(decodeURIComponent(match[2]))
    if (!alias) continue

    const remainder = match[4].trim()
    const bundleMatch = remainder.match(
      /^(.*?)(?: — okf-bundle=`([^`]+)`)$/,
    )
    const description = bundleMatch ? bundleMatch[1].trim() : remainder
    const okfBundle = bundleMatch?.[2]?.trim() ?? ''

    entries.push({
      title: match[1].trim(),
      alias,
      pageType: match[3].trim(),
      description,
      ...(okfBundle ? { okfBundle } : {}),
    })
  }

  return entries
}

const markdownLinkTitle = (value: string): string =>
  value.replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim()

const buildWikiIndex = (
  entries: WikiIndexEntry[],
  updatedAt: string,
): string => {
  const sorted = [...entries].sort((left, right) =>
    left.pageType.localeCompare(right.pageType) || left.title.localeCompare(right.title)
  )

  const rows = sorted.length
    ? sorted
        .map(
          (entry) => {
            const bundle = entry.okfBundle
              ? ` — okf-bundle=\`${entry.okfBundle.replace(/[\r\n`]/g, ' ')}\``
              : ''
            return `- [${markdownLinkTitle(entry.title)}](${HEDGEDOC_PUBLIC_BASE}/n/${entry.alias}) — \`${entry.pageType}\` — ${entry.description.replace(/\r?\n/g, ' ')}${bundle}`
          },
        )
        .join('\n')
    : 'No derived wiki pages yet.'

  return `---\ntype: document\nokf_type: Concept\ntitle: "Memex Wiki Index"\ndescription: "LLM-maintained catalogue of derived Memex wiki pages."\ntags:\n  - memex\n  - memex-wiki\n  - index\nstatus: workarea\nsources: []\n---\n\n# Memex Wiki Index\n\nUpdated: ${updatedAt}\n\nThe pages below are derived knowledge artifacts. Raw HedgeDoc sources remain canonical evidence.\n\n## Pages\n\n${rows}\n`
}

const buildDerivedPage = (
  pageType: string,
  title: string,
  description: string,
  tags: string[],
  sourceAliases: string[],
  okfBundle: string,
  body: string,
  sourcePages: number[],
  sourceAnchor: string,
  benchmarkGoldGeneratorModel: string,
  provenance: string,
  updatedAt: string,
): string => {
  const sourceBlock = sourceAliases.length
    ? `sources:\n${sourceAliases
        .map((alias) => `  - ${yamlQuote(`${HEDGEDOC_PUBLIC_BASE}/n/${alias}`)}`)
        .join('\n')}`
    : 'sources: []'
  const tagLines = tags.map((tag) => `  - ${tag}`).join('\n')
  const okfBundleMetadata =
    pageType === 'source-summary' && okfBundle
      ? `\nmemex_okf_bundle: ${yamlQuote(okfBundle)}`
      : ''
  const sourcePageMetadata =
    pageType === 'source-summary' && sourcePages.length
      ? `\nmemex_source_pages: [${sourcePages.join(', ')}]`
      : ''
  const sourceAnchorMetadata =
    pageType === 'source-summary' && sourceAnchor
      ? `\nmemex_source_anchor: ${yamlQuote(sourceAnchor)}`
      : ''
  const benchmarkMetadata =
    pageType === 'source-summary' && benchmarkGoldGeneratorModel
      ? `\nmemex_benchmark_gold_generator_model: ${yamlQuote(benchmarkGoldGeneratorModel)}\nmemex_benchmark_role: "none"`
      : ''

  return `---\ntype: document\nokf_type: Concept\ntitle: ${yamlQuote(title)}\ndescription: ${yamlQuote(description)}\ntags:\n${tagLines}\nstatus: workarea\n${sourceBlock}\nmemex_page_type: ${yamlQuote(pageType)}\nmemex_updated_at: ${yamlQuote(updatedAt)}\nmemex_change_provenance: ${yamlQuote(provenance)}${okfBundleMetadata}${sourcePageMetadata}${sourceAnchorMetadata}${benchmarkMetadata}\n---\n\n${body.trim()}\n`
}

const assertDerivedWikiPage = (markdown: string, alias: string): void => {
  const frontmatter = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
  if (!/^\s*-\s+memex-wiki\s*$/m.test(frontmatter)) {
    throw new Error(`Refusing to update ${alias}: note is not a Memex derived wiki page`)
  }
}

// The index and page caches reduce redundant GETs; all source writes still
// use original uncached fetchNote + optimistic concurrency checks.
const readWikiCatalogueCached = async (token: string): Promise<WikiCatalogueSnapshot> => {
  const now = Date.now()
  const prior = wikiCatalogueCache
  if (prior && now - prior.storedAt < WIKI_READ_CACHE_TTL_MS) return prior.value
  if (wikiCataloguePending) {
    try {
      return await wikiCataloguePending
    } catch (error) {
      if (isRateLimited(error) && prior &&
          Date.now() - prior.storedAt < WIKI_READ_CACHE_STALE_429_MS) {
        return prior.value
      }
      throw error
    }
  }

  const generation = wikiCacheGeneration
  const pending = (async (): Promise<WikiCatalogueSnapshot> => {
    const index = await fetchNote(WIKI_INDEX_ALIAS, token, true)
    const snapshot: WikiCatalogueSnapshot = { pages: parseWikiIndex(index) }
    if (generation === wikiCacheGeneration) {
      wikiCatalogueCache = { value: snapshot, storedAt: Date.now() }
    }
    return snapshot
  })()
  wikiCataloguePending = pending
  try {
    return await pending
  } catch (error) {
    // Under an active 429 window, a recently fetched catalogue is safer than
    // repeatedly hammering HedgeDoc. Never use a stale cache for mutations.
    if (isRateLimited(error) && prior &&
        Date.now() - prior.storedAt < WIKI_READ_CACHE_STALE_429_MS) {
      return prior.value
    }
    throw error
  } finally {
    if (wikiCataloguePending === pending) wikiCataloguePending = null
  }
}

const readWikiPageCached = async (alias: string, token: string): Promise<string> => {
  const now = Date.now()
  const prior = wikiPageCache.get(alias)
  if (prior && now - prior.storedAt < WIKI_READ_CACHE_TTL_MS) return prior.value
  const existing = wikiPagePending.get(alias)
  if (existing) {
    try {
      return await existing
    } catch (error) {
      if (isRateLimited(error) && prior &&
          Date.now() - prior.storedAt < WIKI_READ_CACHE_STALE_429_MS) {
        return prior.value
      }
      throw error
    }
  }

  const generation = wikiCacheGeneration
  const pending = (async (): Promise<string> => {
    const markdown = await fetchNote(alias, token)
    if (markdown === null) throw new Error(`Derived wiki page ${alias} is missing`)
    assertDerivedWikiPage(markdown, alias)
    if (generation === wikiCacheGeneration) {
      wikiPageCache.delete(alias)
      wikiPageCache.set(alias, { value: markdown, storedAt: Date.now() })
      while (wikiPageCache.size > WIKI_READ_PAGE_CACHE_MAX) {
        const oldest = wikiPageCache.keys().next().value
        if (oldest === undefined) break
        wikiPageCache.delete(oldest)
      }
    }
    return markdown
  })()
  wikiPagePending.set(alias, pending)
  try {
    return await pending
  } catch (error) {
    if (isRateLimited(error) && prior &&
        Date.now() - prior.storedAt < WIKI_READ_CACHE_STALE_429_MS) {
      return prior.value
    }
    throw error
  } finally {
    if (wikiPagePending.get(alias) === pending) wikiPagePending.delete(alias)
  }
}

export async function GET(request: NextRequest) {
  try {
    const token = await readMemexApiToken()
    const { pages } = await readWikiCatalogueCached(token)
    const requestedAlias = normalizeAlias(request.nextUrl.searchParams.get('alias'))

    if (request.nextUrl.searchParams.has('alias')) {
      if (!requestedAlias) {
        return NextResponse.json({ error: 'Invalid alias' }, { status: 400 })
      }
      if (!pages.some((page) => page.alias === requestedAlias)) {
        return NextResponse.json(
          { error: 'Alias is not a registered Memex derived wiki page' },
          { status: 404 },
        )
      }
      const markdown = await readWikiPageCached(requestedAlias, token)
      return NextResponse.json(
        { alias: requestedAlias, markdown },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    }

    return NextResponse.json(
      { indexAlias: WIKI_INDEX_ALIAS, count: pages.length, pages },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Memex wiki lookup failed'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

// MEMEX_OKF_BUNDLE_MANAGEMENT_V1: metadata-only, operator-confirmed batch merge.
const BUNDLE_ALIASES_PATH = '/data/projects/hedgedoc/memex/okf-bundle-aliases.json'
const bundleSlug = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || value.length > 120) {
    throw new Error('Use a lowercase hyphen-separated bundle name (maximum 120 characters)')
  }
  normalizeOkfBundle(value, 'source-summary')
  return value
}
const readBundleAliases = async (): Promise<Map<string, string>> => {
  let raw: string
  try { raw = await readFile(BUNDLE_ALIASES_PATH, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw error
  }
  const data = JSON.parse(raw) as { version?: unknown; aliases?: unknown }
  if (data.version !== 1 || !data.aliases || typeof data.aliases !== 'object' || Array.isArray(data.aliases)) {
    throw new Error('Invalid canonical OKF bundle alias file')
  }
  const aliases = new Map(Object.entries(data.aliases).map(([from, to]) => [bundleSlug(from), bundleSlug(to)] as const))
  for (const name of aliases.keys()) resolveBundleAlias(name, aliases)
  return aliases
}
const resolveBundleAlias = (name: string, aliases: Map<string, string>): string => {
  const seen = new Set<string>()
  while (aliases.has(name.toLowerCase())) {
    if (seen.has(name.toLowerCase())) throw new Error('Cycle in canonical OKF bundle aliases')
    seen.add(name.toLowerCase())
    name = aliases.get(name.toLowerCase())!
  }
  return name
}
const writeBundleAliases = async (aliases: Map<string, string>): Promise<void> => {
  const temporary = `${BUNDLE_ALIASES_PATH}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, aliases: Object.fromEntries(aliases) }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    await rename(temporary, BUNDLE_ALIASES_PATH)
  } finally { await unlink(temporary).catch(() => undefined) }
}
let bundleMergeActive = false
let ordinaryWikiWrites = 0
const bundleOperationIdle = async (): Promise<void> => {
  const proc = spawnSync('pgrep', ['-f', '(^|/)(process_queue_batch|process_queue_once|refresh_trails|memex-prefix-session-a)\\.py([[:space:]]|$)'], { encoding: 'utf8' })
  if (proc.status !== 1) throw new Error('Stop queue/Trail/Session A processing before changing bundles (or process check failed)')
  for (const [path, allowed] of [
    [process.env.MEMEX_OKF_SOURCE_PREVIEW_PATH ?? '/data/projects/hedgedoc/memex/okf-source-refresh-preview.json', 'applied'],
    [process.env.MEMEX_OKF_WIKI_PUBLISH_PATH ?? '/data/projects/hedgedoc/memex/okf-wiki-publish.json', 'completed'],
  ] as const) {
    try {
      const data = JSON.parse(await readFile(path, 'utf8')) as { state?: string }
      if (data.state !== allowed) throw new Error(`Finish or discard the outstanding OKF operation before merging: ${path} (${data.state ?? 'unknown'})`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}
const bundleMetadataChange = (markdown: string, alias: string, from: string, to: string): string => {
  assertDerivedWikiPage(markdown, alias)
  const header = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/)
  if (!header || !/^memex_page_type:\s*"source-summary"\s*$/m.test(header[1])) {
    throw new Error(`Not a source-summary: ${alias}`)
  }
  const fields = [...header[1].matchAll(/^memex_okf_bundle:[ \t]*([^\r\n]+)\r?$/gm)]
  if (fields.length !== 1) throw new Error(`Missing or duplicate bundle metadata: ${alias}`)
  const value = fields[0][1].trim()
  // The existing Wiki writer uses JSON-quoted YAML values. Accept plain slug values too.
  const current = value.startsWith('"') ? JSON.parse(value) : value
  if (current === to) return markdown // Resume after note write but before catalogue checkpoint.
  if (current !== from) throw new Error(`Bundle metadata differs from catalogue: ${alias}`)
  const revised = header[0].replace(/^memex_okf_bundle:[^\r\n]+/m, `memex_okf_bundle: ${yamlQuote(to)}`)
  return revised + markdown.slice(header[0].length)
}
const bundleMerge = async (request: NextRequest, body: WikiMutationRequest) => {
  const origin = request.headers.get('origin')
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host')
  if (!origin || !host || new URL(origin).host !== host || !(await authorizedOkfOperator(request)) || !(await okfRelationsWriteEnabled())) {
    return NextResponse.json({ error: 'Signed-in OKF operator and enabled writes required' }, { status: 403 })
  }
  if (bundleMergeActive || ordinaryWikiWrites) throw new Error('Wiki mutation is active; retry when idle')
  bundleMergeActive = true
  try {
    await bundleOperationIdle()
    const from = bundleSlug(body.from)
    const to = bundleSlug(body.to)
    if (from === to) throw new Error('Choose a different target bundle')
    const token = await readMemexApiToken()
    const index = await fetchNote(WIKI_INDEX_ALIAS, token)
    if (index === null) throw new Error('Missing Wiki catalogue')
    const aliases = await readBundleAliases()
    if (resolveBundleAlias(to, aliases) !== to) throw new Error('Target is a retired bundle alias; choose its canonical name')
    if (aliases.has(from) && resolveBundleAlias(from, aliases) !== to) throw new Error('Source is already mapped to a different canonical bundle')
    const registry = parseWikiIndex(index)
    const affected = registry.filter((p) => p.pageType === 'source-summary' && p.okfBundle === from)
    if (!affected.length) throw new Error('No source summaries remain in the selected bundle')
    const batch = affected.slice(0, 4)
    const previewHash = markdownHash(JSON.stringify([index, [...aliases], from, to]))
    if (body.action === 'bundle-preview') return NextResponse.json({
      previewHash, from, to, total: affected.length, batch: batch.map((p) => p.alias),
    })
    if (body.confirmation !== 'MERGE' || body.previewHash !== previewHash) throw new Error('Stale preview or missing MERGE confirmation')
    const edits: Array<{ alias: string; before: string; after: string }> = []
    for (const p of batch) {
      const before = await fetchNote(p.alias, token)
      if (before === null) throw new Error(`Missing source-summary: ${p.alias}`)
      edits.push({ alias: p.alias, before, after: bundleMetadataChange(before, p.alias, from, to) })
    }
    // Change only the matching catalogue rows, preserving unrelated content, order and graph links.
    const selected = new Set(batch.map((p) => p.alias))
    const changed = new Set<string>()
    const revisedIndex = index.split('\n').map((line) => {
      const p = parseWikiIndex(line)[0]
      if (!p || !selected.has(p.alias)) return line
      const suffix = ` — okf-bundle=\`${from}\``
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
      if (!trimmed.endsWith(suffix) || changed.has(p.alias)) throw new Error(`Unexpected catalogue row: ${p.alias}`)
      changed.add(p.alias)
      return trimmed.slice(0, -suffix.length) + ` — okf-bundle=\`${to}\`` + (line.endsWith('\r') ? '\r' : '')
    }).join('\n')
    if (changed.size !== batch.length) throw new Error('Not all previewed catalogue rows could be located')
    if ((await fetchNote(WIKI_INDEX_ALIAS, token)) !== index) throw new Error('Stale preview: Wiki catalogue changed before merge')
    // Before any persistent write, retain exact originals and the previous mapping.
    const backup = `/backups/builds/memex-bundle-merge-${Date.now()}-${randomBytes(6).toString('hex')}.json`
    await writeFile(backup, JSON.stringify({ version: 1, from, to, index, aliases: Object.fromEntries(aliases), notes: edits.map(({ alias, before }) => ({ alias, markdown: before })) }, null, 2), { flag: 'wx', mode: 0o600 })
    invalidateWikiReadCache()
    try {
      // Retire the old spelling before updating the notes. A partial batch can be resumed with the same source/target.
      aliases.set(from, to)
      await writeBundleAliases(aliases)
      for (const edit of edits) {
        if (edit.before !== edit.after) await putNote(edit.alias, edit.after, token, markdownHash(edit.before))
      }
      await putNote(WIKI_INDEX_ALIAS, revisedIndex, token, markdownHash(index))
    } catch (error) {
      throw new Error(`Bundle merge interrupted; retry the same source and target after checking the error. Backup: ${backup}. ${error instanceof Error ? error.message : String(error)}`)
    }
    return NextResponse.json({ merged: batch.length, remaining: affected.length - batch.length, backup, marker: 'MEMEX_OKF_BUNDLE_MANAGEMENT_V1' })
  } finally {
    invalidateWikiReadCache()
    bundleMergeActive = false
  }
}

export async function POST(request: NextRequest) {
  let counted = false
  try {
    const body = (await request.json()) as WikiMutationRequest
    if (body.action === 'bundle-preview' || body.action === 'bundle-merge') return await bundleMerge(request, body)
    if (bundleMergeActive) throw new Error('Bundle merge active; retry Wiki mutation when idle')
    ordinaryWikiWrites += 1
    counted = true
    const dryRun = body.dryRun === true
    const provenance = cleanText(
      body.provenance ?? 'conversation',
      'provenance',
      240,
    )

    // MEMEX_OKF_PUBLICATION_ALIAS_LIMIT_V4: publishing may adopt its own previously created notes, never overwrite them.
    const okfPublication = /^okf-(?:source-navigation|nodebook-graph)-[0-9a-f]{32}$/.test(provenance)
    if (!Array.isArray(body.pages) || body.pages.length === 0) {
      return NextResponse.json({ error: 'pages must be a non-empty array' }, { status: 400 })
    }
    if (body.pages.length > 12) {
      return NextResponse.json({ error: 'A mutation may change at most 12 wiki pages' }, { status: 400 })
    }

    invalidateWikiReadCache()
    const token = await readMemexApiToken()
    const currentIndex = await fetchNote(WIKI_INDEX_ALIAS, token, true)
    const registry = parseWikiIndex(currentIndex)
    const registeredAliases = new Set(registry.map((entry) => entry.alias))
    const requestTimestamp = new Date().toISOString()

    const bundleAliases = await readBundleAliases()
    const normalized = (body.pages as WikiPageMutation[]).map((page) => {
      const requestedAlias = normalizeAlias(page.alias)
      if (page.alias !== undefined && !requestedAlias) {
        throw new Error('Invalid page alias')
      }

      const pageType = normalizePageType(page.pageType)
      const title = cleanText(page.title, 'title', 160)
      const sourceAliases = normalizeSourceAliases(page.sourceAliases)
      if (pageType === 'source-summary' && sourceAliases.length !== 1) {
        throw new Error('source-summary must reference exactly one raw HedgeDoc source alias')
      }
      const sourceSummaryAlias =
        pageType === 'source-summary'
          ? deterministicSourceSummaryAlias(sourceAliases[0])
          : ''
      const registeredMatch = registry.find(
        (entry) =>
          entry.pageType === pageType &&
          entry.title.localeCompare(title, undefined, { sensitivity: 'base' }) === 0,
      )
      if (pageType === 'source-summary' && requestedAlias && requestedAlias !== sourceSummaryAlias) {
        throw new Error(`source-summary alias must be deterministic for ${sourceAliases[0]}`)
      }
      const alias =
        sourceSummaryAlias || requestedAlias || registeredMatch?.alias || derivedAlias(pageType, title)
      if (okfPublication && alias !== derivedAlias(pageType, title)) {
        throw new Error(`STALE: OKF publication alias differs from planned alias for ${title}`)
      }
      const explicitAlias = Boolean(requestedAlias)
      if (explicitAlias && pageType !== 'source-summary' && !registeredAliases.has(alias)) {
        throw new Error(
          `Refusing to update ${alias}: it is not registered in ${WIKI_INDEX_ALIAS}`,
        )
      }

      const description = cleanText(page.description, 'description', 500)
      const tags = normalizeTags(page.tags, pageType)
      const okfBundle = resolveBundleAlias(normalizeOkfBundle(page.okfBundle, pageType), bundleAliases)
      const sourcePages = normalizeSourcePages(page.sourcePages, pageType)
      const sourceAnchor = normalizeSourceAnchor(page.sourceAnchor, pageType)
      const benchmarkGoldGeneratorModel = normalizeBenchmarkGoldGeneratorModel(
        page.benchmarkGoldGeneratorModel,
        pageType,
      )
      const expectedCurrentHash = normalizeExpectedHash(page.expectedCurrentHash)
      if (page.expectMissing !== undefined && typeof page.expectMissing !== 'boolean') {
        throw new Error('expectMissing must be a boolean')
      }
      const expectMissing = page.expectMissing === true
      if (expectedCurrentHash && expectMissing) {
        throw new Error('expectedCurrentHash and expectMissing are mutually exclusive')
      }
      const normalizedBody = normalizeBody(page.body, title)
      const markdown = buildDerivedPage(
        pageType,
        title,
        description,
        tags,
        sourceAliases,
        okfBundle,
        normalizedBody,
        sourcePages,
        sourceAnchor,
        benchmarkGoldGeneratorModel,
        provenance,
        requestTimestamp,
      )

      return {
        alias,
        pageType,
        title,
        description,
        okfBundle,
        sourceAliases,
        sourcePages,
        sourceAnchor,
        markdown,
        expectedCurrentHash,
        expectMissing,
      }
    })

    if (dryRun) {
      return NextResponse.json({
        dryRun: true,
        provenance,
        count: normalized.length,
        pages: normalized,
      })
    }

    // Validate the whole batch before writing; atomic conditional PUT closes
    // the race between this snapshot and each individual note update.
    const seenAliases = new Set<string>()
    const planned = [] as Array<{ page: (typeof normalized)[number]; existingHash: string | null; preserveExisting: boolean }>
    for (const page of normalized) {
      if (seenAliases.has(page.alias)) throw new Error(`Duplicate wiki mutation: ${page.alias}`)
      seenAliases.add(page.alias)
      const existing = await fetchNote(page.alias, token, true)
      if (page.expectMissing && existing !== null) {
        throw new Error(`Stale preview: expected ${page.alias} to be missing`)
      }
      if (page.expectedCurrentHash &&
        (existing === null || markdownHash(existing) !== page.expectedCurrentHash)) {
        throw new Error(`Stale preview: ${page.alias} changed since preview`)
      }
      let preserveExisting = false
      if (existing !== null) {
        if (!okfPublication) assertDerivedWikiPage(existing, page.alias)
        if (okfPublication) {
          const frontmatter = existing.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ''
          const lines = new Set(frontmatter.split(/\r?\n/))
          if (!/^\s*-\s+memex-wiki\s*$/m.test(frontmatter) ||
              !lines.has(`title: ${yamlQuote(page.title)}`) ||
              !lines.has(`memex_page_type: ${yamlQuote(page.pageType)}`) ||
              !lines.has(`memex_change_provenance: ${yamlQuote(provenance)}`) ||
              !lines.has(`description: ${yamlQuote(page.description)}`)) {
            // Preflight only: no note writes have occurred. Preserve the occupied note.
            return NextResponse.json({
              code: 'OKF_PUBLICATION_ALIAS_OCCUPIED_V5',
              alias: page.alias,
              error: `Occupied Wiki alias preserved: ${page.alias}; existing note is not a matching page from this publication`,
            }, { status: 409 })
          }
          preserveExisting = true
        }
      }
      planned.push({ page, existingHash: existing === null ? null : markdownHash(existing), preserveExisting })
    }
    if ((await fetchNote(WIKI_INDEX_ALIAS, token, true)) !== currentIndex) {
      throw new Error('Stale preview: wiki index changed before commit')
    }

    const updatedAt = requestTimestamp
    const committed: Array<WikiIndexEntry & { created: boolean }> = []
    let indexExpectedHash = currentIndex === null ? '' : markdownHash(currentIndex)
    if (currentIndex === null) {
      const initialIndex = buildWikiIndex(registry, updatedAt)
      await createNamedNote(WIKI_INDEX_ALIAS, initialIndex, token)
      indexExpectedHash = markdownHash(initialIndex)
    }

    for (const { page, existingHash, preserveExisting } of planned) {
      const alias = page.alias
      let created = false
      if (existingHash !== null) {
        if (!preserveExisting) await putNote(alias, page.markdown, token, existingHash)
      } else {
        // Creating an alias is protected by HedgeDoc's unique-alias constraint.
        await createNamedNote(alias, page.markdown, token)
        created = true
      }

      committed.push({
        alias,
        pageType: page.pageType,
        title: page.title,
        description: page.description,
        okfBundle: page.okfBundle || undefined,
        created,
      })
    }

    const byAlias = new Map(registry.map((entry) => [entry.alias, entry]))
    for (const page of committed) {
      byAlias.set(page.alias, {
        alias: page.alias,
        pageType: page.pageType,
        title: page.title,
        description: page.description,
        okfBundle: page.okfBundle || undefined,
      })
    }

    await putNote(
      WIKI_INDEX_ALIAS,
      buildWikiIndex([...byAlias.values()], updatedAt),
      token,
      indexExpectedHash,
    )

    invalidateWikiReadCache()
    return NextResponse.json({
      committed: true,
      provenance,
      updatedAt,
      indexAlias: WIKI_INDEX_ALIAS,
      count: committed.length,
      pages: committed,
    })
  } catch (error) {
    invalidateWikiReadCache()
    const message = error instanceof Error ? error.message : 'Memex wiki mutation failed'
    const status = message.startsWith('Stale preview:') ? 409 : 500
    return NextResponse.json({ error: message }, { status })
  } finally {
    if (counted) ordinaryWikiWrites -= 1
  }
}
