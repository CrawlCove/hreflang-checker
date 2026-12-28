/**
 * hreflang checker — the core, pure where it can be.
 *
 * Reads hreflang from the three places Google documents: <link rel="alternate"
 * hreflang> tags in the <head>, the HTTP `Link` response header, and
 * <xhtml:link> annotations inside a sitemap's <url> entries. Validates each
 * code, then checks the things that make a correct-looking set get ignored:
 * no self-referencing tag, no return tag on the alternate, a noindex on the
 * page, or a canonical pointing somewhere else.
 *
 * Same semantics as the hosted tool at crawlcove.com/tools/hreflang-checker
 * and the `hreflang` check in the Crawl Cove desktop crawler, so a finding
 * here means the same thing there.
 */

import { withScheme } from './address.js'
import { XMLParser } from 'fast-xml-parser'

/**
 * Node's fetch sends `accept-language: *` when nothing is set, and some sites
 * cannot read it: rhs.org.uk answered 404 on every page, mozilla.org a redirect.
 * Search engines send no such header. fetch cannot leave it out, but it can be empty.
 */
const NO_LANGUAGE = ''

export type Severity = 'error' | 'warning'

export interface Finding {
  code: string
  severity: Severity
  message: string
  /** The page or sitemap entry the finding is about (absent for whole-run findings). */
  url?: string
}

export interface HreflangTag {
  hreflang: string
  href: string
  source: 'html' | 'header' | 'sitemap'
  valid: boolean
  note?: string
  /** False when the href was written relative — Google requires absolute URLs. */
  absolute: boolean
}

export type ReciprocityStatus = 'ok' | 'missing' | 'unreachable' | 'redirected' | 'not-in-sitemap'

export interface Reciprocity {
  href: string
  hreflang: string
  status: ReciprocityStatus
  note?: string
}

export interface ClusterAnalysis {
  tags: HreflangTag[]
  selfReferencing: boolean
  hasXDefault: boolean
  /** Codes declared for more than one distinct URL. */
  duplicates: string[]
}

export interface PageReport {
  mode: 'page'
  url: string
  finalUrl: string
  status: number | null
  fetchError?: string
  tags: HreflangTag[]
  selfReferencing: boolean
  hasXDefault: boolean
  duplicates: string[]
  reciprocity: Reciprocity[]
  totalAlternates: number
  checked: number
  truncated: boolean
  canonical: string | null
  noindex: boolean
  findings: Finding[]
}

export interface SitemapEntryReport extends ClusterAnalysis {
  loc: string
  reciprocity: Reciprocity[]
}

export interface SitemapReport {
  mode: 'sitemap'
  sitemapUrl: string
  status: number | null
  fetchError?: string
  totalInSitemap: number
  checked: number
  truncated: boolean
  entries: SitemapEntryReport[]
  findings: Finding[]
}

export type Report = PageReport | SitemapReport

export interface Options {
  timeoutMs: number
  userAgent: string
  /** Alternates fetched for the return-tag check in page mode. */
  maxAlternates: number
  /** <url> entries read in sitemap mode. */
  maxSitemapUrls: number
  maxChildSitemaps: number
  concurrency: number
  fetch: typeof fetch
}

export const DEFAULT_OPTIONS: Options = {
  timeoutMs: 10_000,
  userAgent: 'crawlcove-hreflang-checker/1.0 (+https://crawlcove.com/tools/hreflang-checker)',
  maxAlternates: 20,
  maxSitemapUrls: 500,
  maxChildSitemaps: 5,
  concurrency: 4,
  fetch: globalThis.fetch
}

const MAX_BODY_BYTES = 2_000_000

/** The complete ISO 639-1 alpha-2 language code set. */
export const ISO_639_1: ReadonlySet<string> = new Set([
  'aa', 'ab', 'ae', 'af', 'ak', 'am', 'an', 'ar', 'as', 'av', 'ay', 'az',
  'ba', 'be', 'bg', 'bh', 'bi', 'bm', 'bn', 'bo', 'br', 'bs',
  'ca', 'ce', 'ch', 'co', 'cr', 'cs', 'cu', 'cv', 'cy',
  'da', 'de', 'dv', 'dz',
  'ee', 'el', 'en', 'eo', 'es', 'et', 'eu',
  'fa', 'ff', 'fi', 'fj', 'fo', 'fr', 'fy',
  'ga', 'gd', 'gl', 'gn', 'gu', 'gv',
  'ha', 'he', 'hi', 'ho', 'hr', 'ht', 'hu', 'hy', 'hz',
  'ia', 'id', 'ie', 'ig', 'ii', 'ik', 'io', 'is', 'it', 'iu',
  'ja', 'jv',
  'ka', 'kg', 'ki', 'kj', 'kk', 'kl', 'km', 'kn', 'ko', 'kr', 'ks', 'ku', 'kv', 'kw', 'ky',
  'la', 'lb', 'lg', 'li', 'ln', 'lo', 'lt', 'lu', 'lv',
  'mg', 'mh', 'mi', 'mk', 'ml', 'mn', 'mr', 'ms', 'mt', 'my',
  'na', 'nb', 'nd', 'ne', 'ng', 'nl', 'nn', 'no', 'nr', 'nv', 'ny',
  'oc', 'oj', 'om', 'or', 'os',
  'pa', 'pi', 'pl', 'ps', 'pt',
  'qu',
  'rm', 'rn', 'ro', 'ru', 'rw',
  'sa', 'sc', 'sd', 'se', 'sg', 'si', 'sk', 'sl', 'sm', 'sn', 'so', 'sq', 'sr', 'ss', 'st', 'su', 'sv', 'sw',
  'ta', 'te', 'tg', 'th', 'ti', 'tk', 'tl', 'tn', 'to', 'tr', 'ts', 'tt', 'tw', 'ty',
  'ug', 'uk', 'ur', 'uz',
  've', 'vi', 'vo',
  'wa', 'wo',
  'xh',
  'yi', 'yo',
  'za', 'zh', 'zu'
])

/** ISO 3166-1 alpha-2 regions. */
const ISO_3166_1: ReadonlySet<string> = new Set(`
  ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bl bm bn bo bq br bs
  bt bv bw by bz ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee
  eg eh er es et fi fj fk fm fo fr ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm
  hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki km kn kp kr kw ky kz la lb lc
  li lk lr ls lt lu lv ly ma mc md me mf mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz na
  nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw
  sa sb sc sd se sg sh si sj sk sl sm sn so sr ss st sv sx sy sz tc td tf tg th tj tk tl tm tn to
  tr tt tv tw tz ua ug um us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw
`.trim().split(/\s+/))

/** Every three-letter ISO 639-2 code that has a two-letter form: eng is en. */
const TWO_LETTER: ReadonlyMap<string, string> = new Map(`
  aar:aa abk:ab afr:af aka:ak alb:sq amh:am ara:ar arg:an arm:hy asm:as ava:av ave:ae aym:ay
  aze:az bak:ba bam:bm baq:eu bel:be ben:bn bis:bi bod:bo bos:bs bre:br bul:bg bur:my cat:ca
  ces:cs cha:ch che:ce chi:zh chu:cu chv:cv cor:kw cos:co cre:cr cym:cy cze:cs dan:da deu:de
  div:dv dut:nl dzo:dz ell:el eng:en epo:eo est:et eus:eu ewe:ee fao:fo fas:fa fij:fj fin:fi
  fra:fr fre:fr fry:fy ful:ff geo:ka ger:de gla:gd gle:ga glg:gl glv:gv gre:el grn:gn guj:gu
  hat:ht hau:ha heb:he her:hz hin:hi hmo:ho hrv:hr hun:hu hye:hy ibo:ig ice:is ido:io iii:ii
  iku:iu ile:ie ina:ia ind:id ipk:ik isl:is ita:it jav:jv jpn:ja kal:kl kan:kn kas:ks kat:ka
  kau:kr kaz:kk khm:km kik:ki kin:rw kir:ky kom:kv kon:kg kor:ko kua:kj kur:ku lao:lo lat:la
  lav:lv lim:li lin:ln lit:lt ltz:lb lub:lu lug:lg mac:mk mah:mh mal:ml mao:mi mar:mr may:ms
  mkd:mk mlg:mg mlt:mt mon:mn mri:mi msa:ms mya:my nau:na nav:nv nbl:nr nde:nd ndo:ng nep:ne
  nld:nl nno:nn nob:nb nor:no nya:ny oci:oc oji:oj ori:or orm:om oss:os pan:pa per:fa pli:pi
  pol:pl por:pt pus:ps que:qu roh:rm ron:ro rum:ro run:rn rus:ru sag:sg san:sa sin:si slk:sk
  slo:sk slv:sl sme:se smo:sm sna:sn snd:sd som:so sot:st spa:es sqi:sq srd:sc srp:sr ssw:ss
  sun:su swa:sw swe:sv tah:ty tam:ta tat:tt tel:te tgk:tg tgl:tl tha:th tib:bo tir:ti ton:to
  tsn:tn tso:ts tuk:tk tur:tr twi:tw uig:ug ukr:uk urd:ur uzb:uz ven:ve vie:vi vol:vo wel:cy
  wln:wa wol:wo xho:xh yid:yi yor:yo zha:za zho:zh zul:zu
`.trim().split(/\s+/).map((pair) => pair.split(':') as [string, string]))

/**
 * Validate one hreflang value: `x-default`, or language[-script][-region]
 * where a 2-letter language must be a real ISO 639-1 code and a region a real ISO 3166-1 one.
 * Google: "other codes that aren't listed in those standards, such as es-419, aren't supported"
 * (developers.google.com/search/docs/specialty/international/localized-versions). The
 * note names the specific mistake when it is one people actually make.
 */
export function validateCode(code: string): { valid: boolean; note?: string } {
  const raw = code.trim()
  const s = raw.toLowerCase()
  if (s === '') return { valid: false, note: 'Empty hreflang value.' }
  if (s === 'x-default') return { valid: true }
  if (s.includes('_')) return { valid: false, note: `"${raw}" uses an underscore; hreflang separates subtags with a hyphen (e.g. "${raw.replace(/_/g, '-')}").` }
  const m = /^([a-z]{2,3})(?:-([a-z]{4}))?(?:-([a-z]{2}|\d{3}))?$/.exec(s)
  if (m === null) {
    if (/^[a-z]{2}-[a-z]{2}-[a-z]{2}$/.test(s)) return { valid: false, note: `"${raw}" has three two-letter subtags; the shape is language[-Script][-REGION], e.g. "zh-Hant-TW".` }
    if (/^[a-z]{4,}$/.test(s)) return { valid: false, note: `"${raw}" is a language name, not a code; use the ISO 639-1 code (e.g. "en", "de").` }
    return { valid: false, note: `"${raw}" doesn't match a language code (e.g. "fr") or a language-region code (e.g. "fr-ca").` }
  }
  const lang = m[1]
  const region = m[3]
  if (lang.length === 2 && !ISO_639_1.has(lang)) {
    if (lang === 'gb') return { valid: false, note: `"${raw}": "gb" is a region, not a language. British English is "en-gb".` }
    return { valid: false, note: `"${raw}": "${lang}" is not an ISO 639-1 language code.` }
  }
  if (lang.length === 3) {
    const two = TWO_LETTER.get(lang)
    return { valid: false, note: `"${raw}": "${lang}" is a three-letter code, and Google only supports two-letter ISO 639-1 language codes. ${two ? `Use "${two}".` : 'Use the closest two-letter language.'}` }
  }
  if (region?.length === 3) return { valid: false, note: `"${raw}": Google does not support numeric regions such as "${region}". Use "${lang}" for every speaker of the language, or one tag per country${lang === 'es' ? ' (e.g. "es-mx")' : ''}.` }
  if (region === 'uk') return { valid: false, note: `"${raw}": there is no region "uk". The United Kingdom's region code is "gb" (e.g. "${lang}-gb").` }
  if (region === 'eu') return { valid: false, note: `"${raw}": "eu" is not a region (there is no ISO country code for the EU). Use one tag per country, or a bare language code.` }
  if (region !== undefined && !ISO_3166_1.has(region)) return { valid: false, note: `"${raw}": "${region}" is not an ISO 3166-1 region code.` }
  if (region === undefined && lang === 'uk') return { valid: true, note: '"uk" is Ukrainian, not the United Kingdom. If this page is British English, use "en-gb".' }
  return { valid: true }
}

/** Fragment stripped, scheme+host lower-cased, default port dropped; unparseable input returned as-is. */
export function normalizeUrl(value: string): string {
  try {
    const u = new URL(value)
    u.hash = ''
    return u.toString()
  } catch {
    return value
  }
}

/** Query keys that only track a visit: campaign tags and the click ids of Google, Meta, Microsoft and Mailchimp. */
const TRACKING_KEY = /^(utm_\w+|gclid|gbraid|wbraid|dclid|fbclid|msclkid|srsltid|yclid|igshid|mc_cid|mc_eid|_ga|_gl)$/i

/** The address without its tracking parameters. The rest of the query is kept byte for byte. */
export function withoutTracking(url: string): string {
  const [, base, query, hash] = /^([^?#]*)(?:\?([^#]*))?(#.*)?$/s.exec(url) ?? [url, url]
  if (query === undefined) return url
  const pairs = query.split('&')
  const kept = pairs.filter((pair) => !TRACKING_KEY.test(pair.split('=', 1)[0]))
  if (kept.length === pairs.length) return url
  return base + (kept.length > 0 ? '?' + kept.join('&') : '') + (hash ?? '')
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** The five XML entities and every numeric one: WordPress writes & in a link as &#038;. */
function decodeEntities(s: string): string {
  return s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (whole, hex, dec, name) => {
    if (name) return NAMED[name.toLowerCase()]
    const code = hex ? parseInt(hex, 16) : Number(dec)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

function attr(tag: string, name: string): string | null {
  // Not data-href for href.
  const m = new RegExp(`[\\s"'/]${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag)
  if (m === null) return null
  return decodeEntities((m[1] ?? m[2] ?? m[3] ?? '').trim())
}

function isAbsolute(href: string): boolean {
  return /^https?:\/\//i.test(href.trim())
}

function resolve(base: string, href: string): string | null {
  try {
    const u = new URL(href, base)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.toString()
  } catch {
    return null
  }
}

/** Only the <head> counts (falling back to the whole document when there is none). */
function headOf(source: string): string {
  // A tag somebody commented out is not on the page.
  const html = source.replace(/<!--[\s\S]*?-->/g, '')
  const m = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html)
  return m ? m[1] : html
}

/** `<link rel="alternate" hreflang="…" href="…">` tags from the document head. */
export function extractHreflangTags(baseUrl: string, html: string): HreflangTag[] {
  const out: HreflangTag[] = []
  for (const tag of headOf(html).match(/<link\b[^>]*>/gi) ?? []) {
    const rel = attr(tag, 'rel')
    if (rel === null || !rel.toLowerCase().split(/\s+/).includes('alternate')) continue
    const hreflang = attr(tag, 'hreflang')
    const hrefRaw = attr(tag, 'href')
    if (!hreflang || !hrefRaw) continue
    const href = resolve(baseUrl, hrefRaw)
    if (href === null) continue
    const v = validateCode(hreflang)
    out.push({ hreflang, href, source: 'html', valid: v.valid, note: v.note, absolute: isAbsolute(hrefRaw) })
  }
  return out
}

/** `Link: <url>; rel="alternate"; hreflang="en", <url2>; …` from the response header. */
export function extractHreflangFromLinkHeader(header: string | null | undefined, baseUrl: string): HreflangTag[] {
  if (!header || header.trim() === '') return []
  const out: HreflangTag[] = []
  for (const part of header.split(/,(?=\s*<)/)) {
    const m = /^\s*<([^>]*)>\s*((?:;[^;]*)*)$/.exec(part)
    if (m === null) continue
    const params: Record<string, string> = {}
    for (const p of m[2].split(';')) {
      const kv = /^\s*([a-z-]+)\s*=\s*(?:"([^"]*)"|([^\s"]+))\s*$/i.exec(p)
      if (kv) params[kv[1].toLowerCase()] = (kv[2] ?? kv[3] ?? '').trim()
    }
    if (!(params.rel ?? '').toLowerCase().split(/\s+/).includes('alternate')) continue
    if (!params.hreflang) continue
    const href = resolve(baseUrl, m[1])
    if (href === null) continue
    const v = validateCode(params.hreflang)
    out.push({ hreflang: params.hreflang, href, source: 'header', valid: v.valid, note: v.note, absolute: isAbsolute(m[1]) })
  }
  return out
}

/** The page's `<link rel="canonical">`, resolved; null when absent or unparseable. */
export function extractCanonical(baseUrl: string, html: string): string | null {
  for (const tag of headOf(html).match(/<link\b[^>]*>/gi) ?? []) {
    const rel = attr(tag, 'rel')
    if (rel === null || !rel.toLowerCase().split(/\s+/).includes('canonical')) continue
    const href = attr(tag, 'href')
    if (href) return resolve(baseUrl, href)
  }
  return null
}

/** `none` is Google's short form of `noindex, nofollow`; "max-image-preview: none" is about pictures. */
function saysNoindex(directives: string): boolean {
  return /(^|[\s,])(noindex|none)(?=[\s,]|$)/i.test(directives.replace(/max-[a-z-]+\s*:\s*[^\s,]+/gi, ''))
}

/** A header rule can name a crawler ("otherbot: noindex, nofollow"), and the name holds until the next one. */
function headerSaysNoindex(header: string): boolean {
  let forGoogle = true
  for (const part of header.split(',')) {
    const named = /^\s*(?!max-|unavailable_after)([\w-]+)\s*:\s*(.*)$/is.exec(part)
    if (named) forGoogle = /^googlebot$/i.test(named[1])
    if (forGoogle && saysNoindex(named ? named[2] : part)) return true
  }
  return false
}

/** True when the X-Robots-Tag header or a robots/googlebot meta tag keeps the page out of Google. */
export function isNoindex(xRobotsTag: string | null | undefined, html: string): boolean {
  if (xRobotsTag && headerSaysNoindex(xRobotsTag)) return true
  for (const tag of headOf(html).match(/<meta\b[^>]*>/gi) ?? []) {
    const name = (attr(tag, 'name') ?? '').toLowerCase()
    if (name !== 'robots' && name !== 'googlebot') continue
    if (saysNoindex(attr(tag, 'content') ?? '')) return true
  }
  return false
}

function dedupeTags(tags: HreflangTag[]): HreflangTag[] {
  const seen = new Set<string>()
  const out: HreflangTag[] = []
  for (const t of tags) {
    const key = `${t.hreflang.toLowerCase()}|${normalizeUrl(t.href)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

/** Self-reference, x-default and conflicting-code analysis of one page's tag set. Pure. */
export function analyseCluster(pageUrl: string, tags: HreflangTag[]): ClusterAnalysis {
  const self = normalizeUrl(pageUrl)
  const urlsByCode = new Map<string, Set<string>>()
  let selfReferencing = false
  let hasXDefault = false
  for (const t of tags) {
    const code = t.hreflang.toLowerCase()
    if (code === 'x-default') hasXDefault = true
    if (normalizeUrl(t.href) === self) selfReferencing = true
    const set = urlsByCode.get(code) ?? new Set<string>()
    set.add(normalizeUrl(t.href))
    urlsByCode.set(code, set)
  }
  const duplicates = [...urlsByCode.entries()].filter(([, urls]) => urls.size > 1).map(([code]) => code)
  return { tags, selfReferencing, hasXDefault, duplicates }
}

/** The findings a cluster analysis implies, the same for page and sitemap mode. Pure. */
export function clusterFindings(url: string, a: ClusterAnalysis, reciprocity: Reciprocity[]): Finding[] {
  const out: Finding[] = []
  for (const t of a.tags) {
    if (!t.valid) out.push({ code: 'invalid-code', severity: 'error', url, message: `hreflang="${t.hreflang}" (${t.source}): ${t.note ?? 'invalid'}` })
    else if (t.note) out.push({ code: 'suspicious-code', severity: 'warning', url, message: `hreflang="${t.hreflang}" (${t.source}): ${t.note}` })
    if (!t.absolute) out.push({ code: 'relative-href', severity: 'error', url, message: `hreflang="${t.hreflang}" points at a relative URL; Google requires absolute URLs including the scheme (resolved here to ${t.href}).` })
  }
  if (!a.selfReferencing) out.push({ code: 'missing-self-reference', severity: 'error', url, message: 'No hreflang tag points at this URL itself. Every page in a cluster must list itself, or Google ignores the set.' })
  if (!a.hasXDefault) out.push({ code: 'missing-x-default', severity: 'warning', url, message: 'No x-default tag. Without one, visitors whose language matches nothing in the set get whatever Google picks.' })
  for (const code of a.duplicates) out.push({ code: 'duplicate-code', severity: 'error', url, message: `hreflang="${code}" is declared for more than one URL; each language/region may name only one page.` })
  for (const r of reciprocity) {
    if (r.status === 'missing') out.push({ code: 'missing-return-tag', severity: 'error', url, message: `${r.href} (hreflang="${r.hreflang}") does not link back to ${url}. Both pages must reference each other or Google ignores the pair.` })
    else if (r.status === 'unreachable') out.push({ code: 'alternate-unreachable', severity: 'error', url, message: `${r.href} (hreflang="${r.hreflang}") could not be fetched${r.note ? `: ${r.note}` : ''}.` })
    else if (r.status === 'redirected') out.push({ code: 'alternate-redirects', severity: 'warning', url, message: `${r.href} (hreflang="${r.hreflang}") redirects; hreflang should name the final URL, not a redirect.` })
    else if (r.status === 'not-in-sitemap') out.push({ code: 'not-in-sitemap', severity: 'warning', url, message: `${r.href} (hreflang="${r.hreflang}") is not its own <url> entry in this sitemap, so its return tag cannot be confirmed from here.` })
  }
  return out
}

interface Fetched {
  status: number | null
  finalUrl: string
  redirected: boolean
  body: string
  linkHeader: string | null
  xRobotsTag: string | null
  contentType: string | null
  error?: string
}

async function fetchOne(url: string, opts: Options, followRedirects: boolean): Promise<Fetched> {
  let current = url
  for (let hop = 0; hop < 6; hop++) {
    let res: Response
    try {
      res = await opts.fetch(current, {
        redirect: 'manual',
        headers: { 'user-agent': opts.userAgent, 'accept-language': NO_LANGUAGE, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
        signal: AbortSignal.timeout(opts.timeoutMs)
      })
    } catch (e) {
      return { status: null, finalUrl: current, redirected: current !== url, body: '', linkHeader: null, xRobotsTag: null, contentType: null, error: e instanceof Error ? e.message : String(e) }
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      // Never leave a body unread: undici throws outside any promise when the host then hangs up.
      await res.body?.cancel().catch(() => {})
      const next = resolve(current, res.headers.get('location') as string)
      if (!followRedirects || next === null) {
        return { status: res.status, finalUrl: next ?? current, redirected: true, body: '', linkHeader: null, xRobotsTag: null, contentType: null }
      }
      current = next
      continue
    }
    const buf = Buffer.from(await res.arrayBuffer())
    return {
      status: res.status,
      finalUrl: current,
      redirected: current !== url,
      body: buf.subarray(0, MAX_BODY_BYTES).toString('utf8'),
      linkHeader: res.headers.get('link'),
      xRobotsTag: res.headers.get('x-robots-tag'),
      contentType: res.headers.get('content-type')
    }
  }
  return { status: null, finalUrl: current, redirected: true, body: '', linkHeader: null, xRobotsTag: null, contentType: null, error: 'too many redirects' }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

/** Page mode: one URL's own tags, then each alternate fetched for its return tag. */
export async function checkPage(input: string, options: Partial<Options> = {}): Promise<PageReport> {
  const opts = { ...DEFAULT_OPTIONS, ...options }
  const url = withScheme(input)
  const base: PageReport = {
    mode: 'page', url, finalUrl: url, status: null, tags: [], selfReferencing: false, hasXDefault: false,
    duplicates: [], reciprocity: [], totalAlternates: 0, checked: 0, truncated: false, canonical: null, noindex: false, findings: []
  }
  const page = await fetchOne(url, opts, true)
  base.status = page.status
  base.finalUrl = page.finalUrl
  if (page.error || page.status === null || page.status >= 400) {
    base.fetchError = page.error ?? `HTTP ${page.status}`
    base.findings.push({ code: 'fetch-error', severity: 'error', url, message: `Could not read the page: ${base.fetchError}.` })
    return base
  }
  // No hreflang tag ever names ?utm_source=…, so a link copied from an email is judged at its clean address.
  const pageUrl = withoutTracking(page.finalUrl)
  const tags = dedupeTags([...extractHreflangTags(pageUrl, page.body), ...extractHreflangFromLinkHeader(page.linkHeader, pageUrl)])
  const canonical = extractCanonical(pageUrl, page.body)
  const canonicalConflict = canonical !== null && normalizeUrl(canonical) !== normalizeUrl(pageUrl)
  base.canonical = canonicalConflict ? canonical : null
  base.noindex = isNoindex(page.xRobotsTag, page.body)
  if (page.redirected) base.findings.push({ code: 'page-redirects', severity: 'warning', url, message: `${url} redirects to ${page.finalUrl}; the tags below were read from the final URL, and alternates should point there.` })
  if (pageUrl !== page.finalUrl) base.findings.push({ code: 'tracking-parameters', severity: 'warning', url, message: `The address carries tracking parameters; the tags were compared with ${pageUrl}.` })
  if (tags.length === 0) {
    base.findings.push({ code: 'no-hreflang', severity: 'warning', url, message: 'No hreflang tags found in the <head> or the HTTP Link header.' })
    if (base.noindex) base.findings.push({ code: 'noindex', severity: 'warning', url, message: 'This page carries a noindex directive.' })
    return base
  }
  // flyingtiger.com/en-GB names itself by its canonical, /en-gb, and so does every version's return link. Not when the
  // set names this address as well: then the canonical is another version, and the conflict is real.
  const names = (u: string) => tags.some((t) => normalizeUrl(t.href) === normalizeUrl(u))
  const namedAs = canonicalConflict && !names(pageUrl) && names(canonical) ? canonical : pageUrl
  const a = analyseCluster(namedAs, tags)
  Object.assign(base, { tags: a.tags, selfReferencing: a.selfReferencing, hasXDefault: a.hasXDefault, duplicates: a.duplicates })

  const self = normalizeUrl(namedAs)
  const seen = new Set<string>([self])
  const alternates: HreflangTag[] = []
  for (const t of tags) {
    const n = normalizeUrl(t.href)
    if (seen.has(n)) continue
    seen.add(n)
    alternates.push(t)
  }
  base.totalAlternates = alternates.length
  const toCheck = alternates.slice(0, opts.maxAlternates)
  base.checked = toCheck.length
  base.truncated = alternates.length > toCheck.length
  base.reciprocity = await mapLimit(toCheck, opts.concurrency, async (t): Promise<Reciprocity> => {
    const r = await fetchOne(t.href, opts, false)
    if (r.redirected) return { href: t.href, hreflang: t.hreflang, status: 'redirected', note: `redirects to ${r.finalUrl}` }
    if (r.error || r.status === null || r.status >= 400) return { href: t.href, hreflang: t.hreflang, status: 'unreachable', note: r.error ?? `HTTP ${r.status}` }
    const theirs = [...extractHreflangTags(t.href, r.body), ...extractHreflangFromLinkHeader(r.linkHeader, t.href)]
    const linksBack = theirs.some((x) => normalizeUrl(x.href) === self)
    return { href: t.href, hreflang: t.hreflang, status: linksBack ? 'ok' : 'missing', note: linksBack ? undefined : 'its own hreflang tags do not list this page' }
  })

  base.findings.push(...clusterFindings(pageUrl, a, base.reciprocity))
  if (base.noindex) base.findings.push({ code: 'noindex', severity: 'error', url, message: 'This page carries a noindex directive. A noindexed page is never served from search, so its hreflang tags are ignored whether or not they are correct.' })
  if (canonicalConflict) base.findings.push({ code: 'canonical-conflict', severity: 'error', url, message: `The canonical tag points at ${canonical}, not this page. Google reads hreflang from the canonical URL, so the tags here may be disregarded in favour of whatever that page declares.` })
  if (base.truncated) base.findings.push({ code: 'alternates-truncated', severity: 'warning', url, message: `Only the first ${base.checked} of ${base.totalAlternates} alternates were fetched for the return-tag check (--max-alternates raises it).` })
  return base
}

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  htmlEntities: true, // numeric ones too
  isArray: (name) => name === 'url' || name === 'sitemap' || name === 'link'
})

interface SitemapEntryRaw {
  loc: string
  tags: HreflangTag[]
}

/** The `<url>` entries of one parsed sitemap body with their xhtml:link tags. Pure. */
export function parseSitemapEntries(body: string): { kind: 'urlset' | 'sitemapindex' | 'unknown'; entries: SitemapEntryRaw[]; children: string[] } {
  let doc: Record<string, unknown>
  try {
    doc = xml.parse(body) as Record<string, unknown>
  } catch {
    return { kind: 'unknown', entries: [], children: [] }
  }
  if (doc.sitemapindex && typeof doc.sitemapindex === 'object') {
    const idx = doc.sitemapindex as { sitemap?: Array<{ loc?: unknown }> }
    return { kind: 'sitemapindex', entries: [], children: (idx.sitemap ?? []).map((s) => String(s.loc ?? '').trim()).filter((s) => s !== '') }
  }
  if (!doc.urlset || typeof doc.urlset !== 'object') return { kind: 'unknown', entries: [], children: [] }
  const urlset = doc.urlset as { url?: Array<Record<string, unknown>> }
  const entries: SitemapEntryRaw[] = []
  for (const u of urlset.url ?? []) {
    const loc = String(u.loc ?? '').trim()
    if (loc === '') continue
    const tags: HreflangTag[] = []
    for (const l of (u.link as Array<Record<string, unknown>> | undefined) ?? []) {
      const rel = String(l['@_rel'] ?? '').toLowerCase().trim()
      const hreflang = String(l['@_hreflang'] ?? '').trim()
      const hrefRaw = String(l['@_href'] ?? '').trim()
      if (rel !== 'alternate' || hreflang === '' || hrefRaw === '') continue
      const href = resolve(loc, hrefRaw)
      if (href === null) continue
      const v = validateCode(hreflang)
      tags.push({ hreflang, href, source: 'sitemap', valid: v.valid, note: v.note, absolute: isAbsolute(hrefRaw) })
    }
    entries.push({ loc, tags })
  }
  return { kind: 'urlset', entries, children: [] }
}

/** Cross-reference every entry's declared tags against each other. Pure. */
export function analyseSitemapEntries(entries: SitemapEntryRaw[]): { entries: SitemapEntryReport[]; findings: Finding[] } {
  const declaredBy = new Map<string, HreflangTag[]>()
  for (const e of entries) declaredBy.set(normalizeUrl(e.loc), e.tags)
  const out: SitemapEntryReport[] = []
  const findings: Finding[] = []
  for (const e of entries) {
    if (e.tags.length === 0) continue
    const locNorm = normalizeUrl(e.loc)
    const a = analyseCluster(e.loc, dedupeTags(e.tags))
    const reciprocity: Reciprocity[] = []
    for (const t of a.tags) {
      const target = normalizeUrl(t.href)
      if (target === locNorm) continue
      const theirs = declaredBy.get(target)
      if (theirs === undefined) {
        reciprocity.push({ href: t.href, hreflang: t.hreflang, status: 'not-in-sitemap' })
        continue
      }
      const linksBack = theirs.some((x) => normalizeUrl(x.href) === locNorm)
      reciprocity.push({ href: t.href, hreflang: t.hreflang, status: linksBack ? 'ok' : 'missing', note: linksBack ? undefined : "that entry's own hreflang tags do not list this URL" })
    }
    out.push({ loc: e.loc, ...a, reciprocity })
    findings.push(...clusterFindings(e.loc, a, reciprocity))
  }
  return { entries: out, findings }
}

/** Sitemap mode: every <url> entry's xhtml:link annotations, reciprocity by cross-reference (no per-page fetch). */
export async function checkSitemap(input: string, options: Partial<Options> = {}): Promise<SitemapReport> {
  const opts = { ...DEFAULT_OPTIONS, ...options }
  const sitemapUrl = withScheme(input)
  const base: SitemapReport = { mode: 'sitemap', sitemapUrl, status: null, totalInSitemap: 0, checked: 0, truncated: false, entries: [], findings: [] }
  const root = await fetchOne(sitemapUrl, opts, true)
  base.status = root.status
  if (root.error || root.status === null || root.status >= 400) {
    base.fetchError = root.error ?? `HTTP ${root.status}`
    base.findings.push({ code: 'fetch-error', severity: 'error', url: sitemapUrl, message: `Could not read the sitemap: ${base.fetchError}.` })
    return base
  }
  const parsed = parseSitemapEntries(root.body)
  let raw: SitemapEntryRaw[] = parsed.entries
  if (parsed.kind === 'sitemapindex') {
    const children = parsed.children.slice(0, opts.maxChildSitemaps)
    if (parsed.children.length > children.length) base.findings.push({ code: 'index-truncated', severity: 'warning', url: sitemapUrl, message: `Only the first ${children.length} of ${parsed.children.length} child sitemaps were read.` })
    const bodies = await mapLimit(children, opts.concurrency, (c) => fetchOne(c, opts, true))
    raw = []
    bodies.forEach((b, i) => {
      if (b.error || b.status === null || b.status >= 400) {
        base.findings.push({ code: 'child-unreachable', severity: 'warning', url: children[i], message: `Child sitemap could not be read: ${b.error ?? `HTTP ${b.status}`}.` })
        return
      }
      raw.push(...parseSitemapEntries(b.body).entries)
    })
  } else if (parsed.kind === 'unknown') {
    base.findings.push({ code: 'not-a-sitemap', severity: 'error', url: sitemapUrl, message: 'That is not an XML sitemap or sitemap index (no <urlset> or <sitemapindex> root).' })
    return base
  }
  base.totalInSitemap = raw.length
  if (raw.length === 0) {
    base.findings.push({ code: 'no-entries', severity: 'error', url: sitemapUrl, message: 'The sitemap has no <url> entries.' })
    return base
  }
  const slice = raw.slice(0, opts.maxSitemapUrls)
  base.checked = slice.length
  base.truncated = raw.length > slice.length
  if (base.truncated) base.findings.push({ code: 'entries-truncated', severity: 'warning', url: sitemapUrl, message: `Only the first ${slice.length} of ${raw.length} entries were checked (--max-urls raises it).` })
  if (!slice.some((e) => e.tags.length > 0)) {
    base.findings.push({ code: 'no-hreflang', severity: 'error', url: sitemapUrl, message: 'No <xhtml:link rel="alternate" hreflang="…"> annotations found inside any <url> entry.' })
    return base
  }
  const a = analyseSitemapEntries(slice)
  base.entries = a.entries
  base.findings.push(...a.findings)
  return base
}
