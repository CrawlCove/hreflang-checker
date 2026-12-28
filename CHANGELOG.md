# Changelog

## 1.1.7 (2026-12-28)

- No language is asked for. Node adds `accept-language: *` to every request, and some sites cannot read it:
  rhs.org.uk answers that with 404 on every page.
- A return link that names the page's canonical counts. `flyingtiger.com/en-GB` calls itself
  `/en-gb`, and all 20 of its other versions were reported as not linking back.

## 1.1.6 (2026-12-26)

- `&#038;` and other numeric entities in an address are read, in a page and in a sitemap.
  WordPress writes every `&` in a link that way, so the checker asked for the wrong address.

## 1.1.5 (2026-12-26)

- `data-href` in front of `href` on a link tag is no longer read as the address, for hreflang
  tags and for the canonical. The same goes for `data-rel`, `data-hreflang` and `data-content`.

## 1.1.4 (2026-12-26)

- `none`, Google's short form of `noindex, nofollow`, counts as noindex. An
  `X-Robots-Tag` rule for another crawler (`otherbot: noindex`) no longer does.
- Tags inside an HTML comment are not read.

## 1.1.3 (2026-12-26)

- A page address with tracking parameters (`utm_…`, `gclid`, `srsltid` and similar) is
  compared at its clean address. Every alternate used to be reported as not linking back,
  with a canonical conflict, because no tag names the tracked address. The report says so
  with a new `tracking-parameters` warning.

## 1.1.2 (2026-12-25)

- `localhost:3000` and private addresses without a scheme are tried over http.
  They were tried over https, which a development server rarely has.
- An address in quotes or <angle brackets>, or with a slip in `https://`, is read.

## 1.1.1 (2026-12-24)

- No longer stops with `ERR_ASSERTION` when a page or an alternate redirects,
  sends a large page along with the redirect, and the host then closes the
  connection.

## 1.1.0 (2026-12-23)

- `invalid-code` now covers codes Google says it does not support: numeric
  regions such as `es-419`, and three-letter languages such as `eng` or `fil`.
  The message names the two-letter code to use when there is one. A CI run that
  passed with one of these codes will now fail.
- Two-letter regions are checked against ISO 3166-1, so `en-xx` is reported.

## 1.0.0 — 2026-09-29

Initial release.

- `hreflang-checker <url>`: reads hreflang from the `<head>` and the HTTP
  `Link` header, validates every code (ISO 639-1 language, optional script and
  region, `x-default`), checks self-reference, `x-default` and duplicate codes,
  fetches each alternate (capped at 20, `--max-alternates`) for its return tag,
  and flags `noindex` and a canonical pointing elsewhere.
- `--sitemap` (auto for `.xml` URLs): reads `<xhtml:link>` annotations from a
  sitemap or sitemap index (first 5 children) and checks return tags by
  cross-reference, no per-page fetch.
- Findings: `fetch-error`, `no-hreflang`, `invalid-code`, `suspicious-code`,
  `relative-href`, `missing-self-reference`, `missing-x-default`,
  `duplicate-code`, `missing-return-tag`, `alternate-unreachable`,
  `alternate-redirects`, `noindex`, `canonical-conflict`, `page-redirects`,
  `alternates-truncated`, `entries-truncated`, `index-truncated`,
  `not-in-sitemap`, `child-unreachable`, `not-a-sitemap`, `no-entries`.
- `--fail-on error|warning|none`, `--json`, `--timeout`, `--user-agent`.
