import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchTenace, lienSuivant, lireRulesetsDepot, paginerJson, protectMainSolide } from '../scripts/reseau.mjs'

test('lienSuivant lit rel=next dans l’en-tête Link', () => {
  assert.equal(lienSuivant(null), null)
  assert.equal(
    lienSuivant('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=1>; rel="prev"'),
    'https://api.github.com/x?page=2',
  )
})

test('paginerJson agrège les pages et s’arrête sur erreur', async () => {
  const pages = {
    'https://x?page=1': {
      ok: true,
      status: 200,
      headers: { get: () => '<https://x?page=2>; rel="next"' },
      json: async () => [{ id: 1 }],
    },
    'https://x?page=2': {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 2 }],
    },
  }
  const r = await paginerJson('https://x?page=1', async (url) => pages[url])
  assert.equal(r.ok, true)
  assert.deepEqual(
    r.items.map((i) => i.id),
    [1, 2],
  )

  const refus = await paginerJson('https://x', async () => ({
    ok: false,
    status: 403,
    headers: { get: () => null },
    text: async () => 'forbidden',
  }))
  assert.equal(refus.ok, false)
  assert.equal(refus.status, 403)
  assert.equal(refus.corpsTexte, 'forbidden')
})

test('protectMainSolide exige PR, checks et au moins un contexte', () => {
  assert.equal(protectMainSolide(null), null)
  assert.equal(protectMainSolide([{ type: 'pull_request' }]), false)
  assert.equal(
    protectMainSolide([{ type: 'pull_request' }, { type: 'required_status_checks' }]),
    false,
    'sans contexte nommé, ce n’est pas Protect main',
  )
  assert.equal(
    protectMainSolide([
      { type: 'pull_request' },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } },
    ]),
    true,
  )
  assert.equal(
    protectMainSolide([{ type: 'pull_request' }, { type: 'required_status_checks' }], { minContexts: 0 }),
    true,
  )
})

test('lireRulesetsDepot agrège liste + protect', async () => {
  const calls = []
  const fetchFn = async (url) => {
    calls.push(url)
    if (url.endsWith('/rulesets')) {
      return {
        ok: true,
        status: 200,
        json: async () => [{ id: 1, enforcement: 'active' }],
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => [
        { type: 'pull_request' },
        { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } },
      ],
    }
  }
  const r = await lireRulesetsDepot('o/r', 'main', fetchFn, { api: 'https://api.example' })
  assert.equal(r.status, 200)
  assert.equal(r.protect, true)
  assert.equal(r.appels, 2)
  assert.equal(calls.length, 2)
})

/* ------------------------------------------------- les hoquets du réseau */

const coupure = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })
/** Joue les réponses dans l'ordre ; une Error est levée. */
function suite(...reponses) {
  const vues = []
  const pauses = []
  const fetchFn = async (url, init) => {
    vues.push([url, init])
    const r = reponses[Math.min(vues.length, reponses.length) - 1]()
    if (r instanceof Error) throw r
    return r
  }
  return { vues, pauses, opts: { fetchFn, dormir: async (ms) => pauses.push(ms), dire: () => {} } }
}

test('fetchTenace rejoue une coupure et un 5xx, puis rend la réponse', async () => {
  const s = suite(
    coupure,
    () => new Response('panne', { status: 502 }),
    () => new Response('{"a":1}', { status: 200, headers: { link: '<x>; rel="next"' } }),
  )
  const r = await fetchTenace('https://x', { headers: { h: '1' } }, s.opts)
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('link'), '<x>; rel="next"')
  assert.deepEqual(await r.json(), { a: 1 })
  assert.deepEqual(s.pauses, [2000, 4000])
  assert.deepEqual(s.vues[2], ['https://x', { headers: { h: '1' } }])
})

test('fetchTenace rejoue une coupure survenue PENDANT la lecture du corps', async () => {
  const s = suite(
    () => ({ status: 200, headers: new Headers(), arrayBuffer: async () => { throw new TypeError('terminated') } }),
    () => new Response('entier', { status: 200 }),
  )
  assert.equal(await (await fetchTenace('https://x', {}, s.opts)).text(), 'entier')
})

test('fetchTenace ne rejoue pas une réponse voulue : 304, 403, 404, 429, corps vide', async () => {
  for (const status of [204, 304, 403, 404, 429]) {
    const s = suite(() => new Response(null, { status }))
    assert.equal((await fetchTenace('https://x', {}, s.opts)).status, status)
    assert.equal(s.vues.length, 1, `HTTP ${status}`)
  }
})

test('fetchTenace renonce après quatre essais : dernière réponse, ou dernière erreur', async () => {
  const panne = suite(() => new Response('', { status: 503 }))
  assert.equal((await fetchTenace('https://x', {}, panne.opts)).status, 503)
  assert.equal(panne.vues.length, 4)

  const muet = suite(coupure)
  await assert.rejects(fetchTenace('https://x', {}, muet.opts), /fetch failed/)
  assert.equal(muet.vues.length, 4)
  assert.deepEqual(muet.pauses, [2000, 4000, 8000])
})

test('fetchTenace dit ce qu’il rejoue, sans la requête de l’adresse', async () => {
  const dits = []
  const s = suite(coupure, () => new Response('ok'))
  await fetchTenace('https://x/y?jeton=secret', {}, { ...s.opts, dire: (t) => dits.push(t) })
  assert.equal(dits.length, 1)
  assert.match(dits[0], /ECONNRESET sur https:\/\/x\/y,/)
  assert.doesNotMatch(dits[0], /secret/)
})
