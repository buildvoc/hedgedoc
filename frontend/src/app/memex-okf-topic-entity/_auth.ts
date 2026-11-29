import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { NextRequest } from 'next/server'

// Operator configuration stays server-side; never send API tokens to browsers.
const HEDGEDOC_PRIVATE_ME = process.env.MEMEX_OKF_PRIVATE_ME_URL ??
  'http://127.0.0.1:3100/api/private/me'
const ENV_PATHS = ['/data/projects/hedgedoc/.env', '/data/projects/hedgedoc/.env.memex']

const setting = async (name: string): Promise<string> => {
  const live = process.env[name]?.trim()
  if (live) return live
  for (const path of ENV_PATHS) {
    let data = ''
    try { data = await readFile(path, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const lines = data.split(/\r?\n/)
    const row = lines.find((line) => line.trim().startsWith(`${name}=`))
    if (!row) continue
    const raw = row.slice(row.indexOf('=') + 1).trim()
    return raw.replace(/^(?:"([^"]*)"|'([^']*)')$/, (_m, a: string, b: string) => a ?? b).trim()
  }
  return ''
}

export const okfRelationsWriteEnabled = async (): Promise<boolean> =>
  (await setting('MEMEX_OKF_RELATIONS_WRITE_ENABLED')) === '1'

/** Operator auth: existing HedgeDoc session, or explicitly enabled
 * terminal-only bearer auth using the existing server-side MEMEX_API_TOKEN.
 * The token is never returned to the browser or logged. Fail closed unless
 * MEMEX_OKF_TERMINAL_TOKEN_AUTH=1 and operator username are configured.
 */
export const authorizedOkfOperator = async (request: NextRequest): Promise<boolean> => {
  const operator = await setting('MEMEX_OKF_REFRESH_OPERATOR_USERNAME')
  if (!operator) return false
  if ((await setting('MEMEX_OKF_TERMINAL_TOKEN_AUTH')) === '1') {
    const auth = request.headers.get('authorization') ?? ''
    const match = /^Bearer ([^\s]+)$/.exec(auth)
    if (match) {
      const expectedToken = await setting('MEMEX_API_TOKEN')
      const expected = Buffer.from(expectedToken, 'utf8')
      const provided = Buffer.from(match[1], 'utf8')
      if (expected.length >= 24 && expected.length === provided.length &&
          timingSafeEqual(expected, provided)) return true
    }
  }
  const cookie = request.headers.get('cookie')
  if (!cookie) return false
  try {
    const response = await fetch(HEDGEDOC_PRIVATE_ME, {
      method: 'GET', cache: 'no-store',
      headers: { Cookie: cookie },
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return false
    const me: unknown = await response.json()
    return !!me && typeof me === 'object' &&
      (me as Record<string, unknown>).username === operator
  } catch {
    return false
  }
}
