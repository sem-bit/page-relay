// Reads a few wiki pages and forwards them to a private endpoint.
// Everything specific (endpoint, key, which pages) comes from repository secrets or from the endpoint itself,
// and nothing is printed, so this public repository and its logs reveal nothing.
// Wiki API rules respected: identified User-Agent, gzip, at most one parse request per 30 seconds.
const HUB = process.env.HUB_URL
const KEY = process.env.RELAY_SECRET
const UA = process.env.RELAY_UA || 'PageRelay/1.0 (+https://github.com/sem-bit/page-relay)'
const COUNT = Number(process.env.PAGES || 2)
const LIVE = process.env.LIVE === 'true'
if (!HUB || !KEY) { console.log('not configured'); process.exit(1) }

const hub = async (body) => {
  const r = await fetch(HUB, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-sync-secret': KEY }, body: JSON.stringify(body) })
  if (!r.ok) throw new Error('endpoint ' + r.status)
  return r.json()
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let ok = 0, failed = 0

// the endpoint can be briefly busy (a 5xx): try once more, and if it's still busy skip this run quietly —
// the next scheduled run picks the pages up, so a busy minute isn't a failed run
const ask = LIVE ? { action: 'next', count: COUNT, liveOnly: true, liveAge: 1 } : { action: 'next', count: COUNT }
let first
try { first = await hub(ask) }
catch (e) {
  if (!/endpoint 5\d\d|fetch failed/.test(String(e?.message))) throw e
  await sleep(20000)
  try { first = await hub(ask) } catch (e2) { console.log('endpoint busy, skipped'); process.exit(0) }
}
const { pages = [], logos = [], nologo = [] } = first
let limited = false
for (const [i, p] of pages.entries()) {
  if (i > 0) await sleep(31000)
  let payload
  try {
    const r = await fetch(`https://liquipedia.net/${p.wiki}/api.php?action=parse&format=json&formatversion=2&prop=text&page=${encodeURIComponent(p.page)}`, { headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip' } })
    // "too many requests": stop here and ask the endpoint to pause for a while (not recorded as a page error)
    if (r.status === 429) { limited = true; try { await hub({ action: 'backoff', minutes: 10 }) } catch {} ; break }
    if (!r.ok) throw new Error('HTTP ' + r.status)
    const j = await r.json()
    if (j.error) throw new Error(j.error.info)
    payload = { action: 'ingest', url: p.url, html: j.parse.text }
  } catch (e) { payload = { action: 'ingest', url: p.url, error: String(e.message || e) } }
  try { await hub(payload); ok++ } catch { failed++ }
}

if (!LIVE && !limited) {
  const infoboxLogo = (html) => {
    const m = html.match(/class="infobox-image[^"]*darkmode[^"]*"[\s\S]{0,800}?<img[^>]+src="([^"]+)"/) || html.match(/class="infobox-image[^"]*"[\s\S]{0,800}?<img[^>]+src="([^"]+)"/)
    return m ? (m[1].startsWith('http') ? m[1] : 'https://liquipedia.net' + m[1]) : null
  }
  for (const t of nologo) {
    const parts = t.page.split('/')
    let found = null
    for (let k = parts.length - 1; k >= 1 && k >= parts.length - 2 && !found; k--) {
      await sleep(31000)
      try {
        const r = await fetch(`https://liquipedia.net/${t.wiki}/api.php?action=parse&format=json&formatversion=2&prop=text&page=${encodeURIComponent(parts.slice(0, k).join('/'))}`, { headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip' } })
        const j = await r.json()
        if (j.parse?.text) found = infoboxLogo(j.parse.text)
      } catch {}
    }
    try { if (found) logos.push({ id: t.id, url: found }); else await hub({ action: 'logo', id: t.id, none: true }) } catch {}
  }
  const thumb = (u, w) => {
    const m = u.match(/^(.*\/commons\/images\/thumb\/.+?)\/\d+px-([^/]+)$/)
    if (m) return `${m[1]}/${w}px-${m[2]}`
    const o = u.match(/^(.*\/commons\/images)\/(.\/..\/([^/]+))$/)
    if (o) return `${o[1]}/thumb/${o[2]}/${w}px-${o[3]}${o[3].endsWith('.svg') ? '.png' : ''}`
    return u
  }
  for (const l of logos) {
    await sleep(2000)
    try {
      let got = null
      for (const u of [...new Set([thumb(l.url, 200), l.url])]) {
        const r = await fetch(u, { headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip' } })
        const type = (r.headers.get('content-type') || '').split(';')[0]
        if (r.ok && type.startsWith('image/')) { got = { type, buf: Buffer.from(await r.arrayBuffer()) }; break }
      }
      if (got) { await hub({ action: 'logo', id: l.id, type: got.type, data: got.buf.toString('base64') }); ok++ }
    } catch { failed++ }
  }
}
console.log(limited ? 'paused (rate limited)' : `done: ${ok} ok, ${failed} failed`)
