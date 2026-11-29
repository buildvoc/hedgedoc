// MEMEX_OKF_CONCEPT_VALIDATION_V6
// Conservative lexical support, not proof of semantic correctness.
const norm = (s: string): string => s.normalize('NFKC').toLowerCase().trim()
const words = (s: string): string[] => norm(s).match(/[\p{L}\p{N}]+/gu) ?? []
const stop = new Set(['the','a','an','of','and','or','in','on','to','for','with','by','from','is','are','as','at','be','this','that'])
const meaningful = (s: string): string[] => {
  const tokens = words(s).filter((w) => !stop.has(w) && w.length >= 2)
  for (const match of norm(s).match(/(?:^|[^\p{L}\p{N}])c(?:\+\+|#)(?=$|[^\p{L}\p{N}])/gu) ?? []) {
    tokens.push(match.includes('++') ? 'c++' : 'c#')
  }
  return tokens
}

export function conceptNameProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'name is not text'
  const name = value.trim().normalize('NFKC')
  if ((name.length < 3 && !/^c#$/i.test(name)) || name.length > 120) return 'invalid name length'
  if (/[\p{Cc}\p{Cf}<>|]/u.test(name)) return 'control or table markup in name'
  if (!/\p{L}/u.test(name)) return 'name has no letters'
  const compact = name.replace(/\s/g, '')
  const alnum = compact.match(/[\p{L}\p{N}]/gu) ?? []
  if (!/^c(?:\+\+|#)$/i.test(name) && (alnum.length < 2 || alnum.length * 2 < [...compact].length)) return 'punctuation-dominated name'
  if (/(.)\1{5,}/u.test(norm(name))) return 'repeated characters in name'
  const tokens = words(name)
  if (!meaningful(name).length) return 'name has no meaningful terms'
  const counts = new Map<string, number>()
  for (const token of tokens) {
    if (stop.has(token)) continue
    counts.set(token, (counts.get(token) ?? 0) + 1)
    if ((counts.get(token) ?? 0) >= 3) return 'repeated terms in name'
  }
  if (/^(?:memex-wiki-|(?:entity|topic)[-_](?:hp|docling)[-_])/i.test(name)) return 'internal alias used as concept name'
  const slug = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (!slug) return 'name cannot form a usable ASCII Wiki alias'
  return null
}

export function conceptEvidenceProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object') return 'invalid evidence object'
  const { name, quote } = value as { name?: unknown; quote?: unknown }
  const bad = conceptNameProblem(name)
  if (bad) return bad
  if (typeof quote !== 'string' || quote.trim().length < 3) return 'missing evidence quote'
  const nameWords = meaningful(name as string)
  const quoteWords = new Set(meaningful(quote))
  if (!nameWords.some((w) => quoteWords.has(w))) return 'no meaningful name term occurs in evidence quote'
  return null
}

export function okfConceptAccepted(value: unknown): boolean {
  return conceptEvidenceProblem(value) === null
}
