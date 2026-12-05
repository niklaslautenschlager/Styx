import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openAskDb } from '../src/db.js'
import {
  ask,
  extractUrls,
  parseSynthesis,
  listThreads,
  getThread,
  deleteThread,
  latestThreadId,
} from '../src/ask.js'

const tmpDirs = []
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

function makeTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-ask-test-'))
  tmpDirs.push(dir)
  return path.join(dir, 'ask.db')
}

async function withFakeEnv(overrides, fn) {
  const keys = [
    'STYX_FAKE',
    'STYX_ASK_DB',
    'STYX_FAKE_DOWN',
    'STYX_FAKE_BAD_SYNTHESIS',
    'STYX_FAKE_ASK_DISAGREE',
    'STYX_FAKE_PARTIAL_COST',
    'STYX_FAKE_ASK_SLOW',
  ]
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  for (const k of keys) delete process.env[k]
  process.env.STYX_FAKE = '1'
  for (const [k, v] of Object.entries(overrides)) {
    if (v == null) delete process.env[k]
    else process.env[k] = String(v)
  }
  try {
    return await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

// --- Unit tests: extractUrls ---

test('extractUrls extracts deduplicated markdown and bare URLs cleanly', () => {
  assert.deepEqual(extractUrls(''), [])
  assert.deepEqual(extractUrls(null), [])

  const md = [
    'Read [Styx Guide](https://example.com/guide) and https://example.com/docs.',
    'Also see (https://en.wikipedia.org/wiki/Styx_(river)) and [River](https://en.wikipedia.org/wiki/Styx_(river)).',
    'Duplicate bare https://example.com/guide and ftp://ignored.example.com and [bad](javascript:alert(1)).',
    'Bare first https://example.com/upgrade then [Upgraded Title](https://example.com/upgrade).',
  ].join('\n')

  assert.deepEqual(extractUrls(md), [
    { url: 'https://example.com/guide', title: 'Styx Guide' },
    { url: 'https://example.com/docs', title: '' },
    { url: 'https://en.wikipedia.org/wiki/Styx_(river)', title: 'River' },
    { url: 'https://example.com/upgrade', title: 'Upgraded Title' },
  ])
})

// --- Unit tests: parseSynthesis ---

test('parseSynthesis validates, clamps agreement, labels bands, and normalizes dissent & sources', () => {
  // Invalid JSON
  assert.equal(parseSynthesis('no json here').ok, false)
  assert.equal(parseSynthesis('```json\n[]\n```').ok, false)
  assert.equal(parseSynthesis('```json\n{"answer": "   "}\n```').ok, false)

  // High agreement with clamping > 100 and vendor case normalization
  const high = parseSynthesis(
    'Here you go:\n```json\n' + JSON.stringify({
      answer: '  ## Answer\nUse SQLite.  ',
      agreement: 140,
      agreement_summary: 'Strong consensus.',
      dissent: [
        { vendor: 'Codex', point: 'Prefers Postgres for heavy concurrency.' },
        { vendor: '', point: 'missing vendor' },
        { vendor: 'agy', point: '   ' },
        null,
      ],
      sources: [
        { title: 'SQLite Docs', url: 'https://www.sqlite.org/docs.html' },
        { title: '', url: 'https://www.sqlite.org/docs.html' },
        'https://example.com/bare',
        { title: 'Bad', url: 'ftp://bad.example.com' },
      ],
    }) + '\n```',
    ['agy', 'claude', 'codex'],
  )
  assert.equal(high.ok, true)
  assert.equal(high.synthesis.answer, '## Answer\nUse SQLite.')
  assert.equal(high.synthesis.agreement, 100)
  assert.equal(high.synthesis.agreementLabel, 'high')
  assert.equal(high.synthesis.agreementSummary, 'Strong consensus.')
  assert.deepEqual(high.synthesis.dissent, [
    { vendor: 'codex', point: 'Prefers Postgres for heavy concurrency.' },
  ])
  assert.deepEqual(high.synthesis.sources, [
    { url: 'https://www.sqlite.org/docs.html', title: 'SQLite Docs' },
    { url: 'https://example.com/bare', title: '' },
  ])

  // Medium (50..79), Low (<50 clamped >=0), Unknown (non-numeric)
  const med = parseSynthesis('{"answer":"ok","agreement":50}')
  assert.equal(med.ok, true)
  assert.equal(med.synthesis.agreement, 50)
  assert.equal(med.synthesis.agreementLabel, 'medium')

  const low = parseSynthesis('{"answer":"ok","agreement":-12}')
  assert.equal(low.ok, true)
  assert.equal(low.synthesis.agreement, 0)
  assert.equal(low.synthesis.agreementLabel, 'low')

  const unk = parseSynthesis('{"answer":"ok","agreement":"high"}')
  assert.equal(unk.ok, true)
  assert.equal(unk.synthesis.agreement, null)
  assert.equal(unk.synthesis.agreementLabel, 'unknown')
})

// --- Integration tests using STYX_FAKE=1 ---

test('ask: full 3-stage happy path with streaming events, merged sources, usage & persistence', async () => {
  const dbPath = makeTempDbPath()
  const events = []

  const turn = await withFakeEnv({ STYX_ASK_DB: dbPath }, () =>
    ask('How should we structure an HTTP API?', {
      vendors: ['agy', 'claude', 'codex'],
      leader: 'claude',
      emit: (ev) => events.push(ev),
    }),
  )

  assert.equal(turn.status, 'done')
  assert.equal(turn.seq, 1)
  assert.deepEqual(turn.vendors, ['agy', 'claude', 'codex'])
  assert.equal(turn.leader, 'claude')
  assert.equal(turn.quick, false)
  assert.equal(turn.skipCritique, false)

  // Stage 1 blind answers
  for (const v of ['agy', 'claude', 'codex']) {
    assert.equal(turn.answers[v].status, 'ok')
    assert.match(turn.answers[v].text, new RegExp(`\\*\\*${v} answer:\\*\\*`))
  }

  // Stage 2 critiques
  for (const v of ['agy', 'claude', 'codex']) {
    assert.equal(turn.critiques[v].status, 'ok')
    assert.match(turn.critiques[v].text, /Peer answers are solid/)
  }

  // Stage 3 synthesis
  assert.equal(turn.synthesis.fallback, false)
  assert.equal(turn.synthesis.synthesizer, 'claude')
  assert.match(turn.synthesis.answer, /## Consensus/)
  assert.equal(turn.synthesis.agreement, 88)
  assert.equal(turn.synthesis.agreementLabel, 'high')
  assert.ok(turn.synthesis.agreementSummary.length > 0)
  assert.deepEqual(turn.synthesis.dissent, [])

  // Merged deduplicated sources with domain & citedBy
  const byUrl = new Map(turn.sources.map((s) => [s.url, s]))
  assert.equal(byUrl.size, 4)
  for (const v of ['agy', 'claude', 'codex']) {
    const s = byUrl.get(`https://example.com/${v}/guide`)
    assert.ok(s, `expected source for ${v}`)
    assert.equal(s.title, `Styx Guide — ${v}`)
    assert.equal(s.domain, 'example.com')
    assert.deepEqual(s.citedBy, [v])
  }
  const ref = byUrl.get('https://example.com/styx/reference')
  assert.ok(ref)
  assert.equal(ref.title, 'Styx Reference')
  assert.equal(ref.domain, 'example.com')
  assert.deepEqual(ref.citedBy, ['claude'])

  // Usage aggregation:
  // blind: 3 * (420 in, 180 out, 0.0042)
  // critique: 3 * (310 in, 120 out, 0.0031)
  // synthesize: 1 * (600 in, 240 out, 0.006)
  assert.equal(turn.usage.total.inputTokens, 3 * 420 + 3 * 310 + 600)
  assert.equal(turn.usage.total.outputTokens, 3 * 180 + 3 * 120 + 240)
  assert.equal(turn.usage.total.partialCost, false)
  assert.ok(Math.abs(turn.usage.total.costUsd - (3 * 0.0042 + 3 * 0.0031 + 0.006)) < 1e-9)
  assert.equal(turn.usage.byVendor.claude.inputTokens, 420 + 310 + 600)
  assert.equal(turn.usage.byVendor.claude.stages.blind.inputTokens, 420)
  assert.equal(turn.usage.byVendor.claude.stages.critique.inputTokens, 310)
  assert.equal(turn.usage.byVendor.claude.stages.synthesize.inputTokens, 600)
  assert.equal(turn.usage.byVendor.agy.stages.synthesize, undefined)

  // Streaming events order and completeness
  const types = events.map((e) => e.type)
  assert.equal(types[0], 'ask.started')
  assert.equal(types.at(-1), 'ask.done')
  assert.deepEqual(
    events.filter((e) => e.type === 'ask.stage').map((e) => e.stage),
    ['blind', 'critique', 'synthesize'],
  )
  assert.ok(events.some((e) => e.type === 'ask.member.start' && e.stage === 'blind' && e.vendor === 'agy'))
  assert.ok(events.some((e) => e.type === 'ask.member.delta' && e.stage === 'blind' && e.vendor === 'claude' && e.text.includes('claude answer')))
  assert.ok(events.some((e) => e.type === 'ask.member.done' && e.stage === 'synthesize' && e.vendor === 'claude' && e.status === 'ok'))
  for (const ev of events) {
    assert.equal(ev.threadId, turn.threadId)
    assert.equal(ev.turnId, turn.id)
    assert.equal(typeof ev.ts, 'number')
  }

  // Verify persisted in SQLite
  const db = openAskDb(dbPath)
  try {
    const thread = getThread(db, turn.threadId)
    assert.ok(thread)
    assert.equal(thread.turns.length, 1)
    assert.equal(thread.turns[0].id, turn.id)
    assert.equal(thread.turns[0].synthesis.agreement, 88)
    assert.equal(latestThreadId(db), turn.threadId)
  } finally {
    db.close()
  }
})

test('ask: --quick mode caps to 2 vendors keeping leader first, and skipCritique skips Stage 2', async () => {
  const dbPath = makeTempDbPath()
  const events = []

  const turn = await withFakeEnv({ STYX_ASK_DB: dbPath }, () =>
    ask('Quick question with no critique', {
      vendors: ['agy', 'codex', 'claude', 'opencode'],
      leader: 'claude',
      quick: true,
      skipCritique: true,
      emit: (ev) => events.push(ev),
    }),
  )

  assert.equal(turn.quick, true)
  assert.equal(turn.skipCritique, true)
  assert.deepEqual(turn.vendors, ['claude', 'agy'])
  assert.deepEqual(Object.keys(turn.answers).sort(), ['agy', 'claude'])
  assert.deepEqual(turn.critiques, {})
  assert.deepEqual(
    events.filter((e) => e.type === 'ask.stage').map((e) => e.stage),
    ['blind', 'synthesize'],
  )
  assert.equal(turn.synthesis.agreement, 88)
  // 2 blind + 1 synthesize, 0 critiques
  assert.equal(turn.usage.total.inputTokens, 2 * 420 + 600)
})

test('ask: single vendor synthesizes directly without critique or synthesize spawn', async () => {
  const dbPath = makeTempDbPath()
  const events = []

  const turn = await withFakeEnv({ STYX_ASK_DB: dbPath }, () =>
    ask('Single vendor question', {
      vendors: ['claude'],
      leader: 'claude',
      emit: (ev) => events.push(ev),
    }),
  )

  assert.deepEqual(events.filter((e) => e.type === 'ask.stage').map((e) => e.stage), ['blind'])
  assert.deepEqual(turn.critiques, {})
  assert.equal(turn.synthesis.agreement, 100)
  assert.equal(turn.synthesis.agreementLabel, 'single')
  assert.equal(turn.synthesis.answer, turn.answers.claude.text)
  assert.equal(turn.usage.total.inputTokens, 420)
})

test('ask: follow-up conversation continuity, listThreads, getThread, latestThreadId, deleteThread', async () => {
  const dbPath = makeTempDbPath()

  const t1 = await withFakeEnv({ STYX_ASK_DB: dbPath }, () =>
    ask('First question in thread A', {
      vendors: ['agy', 'claude'],
      leader: 'claude',
      skipCritique: true,
    }),
  )

  // Create a second independent thread B
  const tB = await withFakeEnv({ STYX_ASK_DB: dbPath }, () =>
    ask('Question in thread B', {
      vendors: ['claude', 'codex'],
      leader: 'claude',
      skipCritique: true,
    }),
  )

  // Follow up on thread A (inheriting vendors/leader from thread A)
  const t2 = await withFakeEnv({ STYX_ASK_DB: dbPath }, () =>
    ask('Follow-up question in thread A', {
      threadId: t1.threadId,
      skipCritique: true,
    }),
  )

  assert.equal(t2.threadId, t1.threadId)
  assert.equal(t2.seq, 2)
  assert.deepEqual(t2.vendors, ['agy', 'claude'])
  assert.match(t2.answers.agy.text, /Building on the earlier consensus/)
  assert.match(t2.synthesis.answer, /This continues from our prior discussion/)

  const db = openAskDb(dbPath)
  try {
    // Thread A was updated most recently, so it should be first
    const threads = listThreads(db)
    assert.equal(threads.length, 2)
    assert.equal(threads[0].id, t1.threadId)
    assert.equal(threads[0].turnCount, 2)
    assert.equal(threads[1].id, tB.threadId)
    assert.equal(threads[1].turnCount, 1)
    assert.equal(latestThreadId(db), t1.threadId)

    const fullA = getThread(db, t1.threadId)
    assert.equal(fullA.turns.length, 2)
    assert.equal(fullA.turns[0].seq, 1)
    assert.equal(fullA.turns[1].seq, 2)
    assert.equal(fullA.turns[1].question, 'Follow-up question in thread A')

    // Delete thread A
    assert.equal(deleteThread(db, t1.threadId), true)
    assert.equal(deleteThread(db, t1.threadId), false)
    assert.equal(getThread(db, t1.threadId), null)
    assert.equal(listThreads(db).length, 1)
    assert.equal(latestThreadId(db), tB.threadId)
  } finally {
    db.close()
  }
})

test('ask: partial vendor failure (STYX_FAKE_DOWN=codex) succeeds with surviving members', async () => {
  const dbPath = makeTempDbPath()

  const turn = await withFakeEnv({ STYX_ASK_DB: dbPath, STYX_FAKE_DOWN: 'codex' }, () =>
    ask('What happens when one member is down?', {
      vendors: ['agy', 'claude', 'codex'],
      leader: 'claude',
    }),
  )

  assert.equal(turn.status, 'done')
  assert.equal(turn.answers.agy.status, 'ok')
  assert.equal(turn.answers.claude.status, 'ok')
  assert.equal(turn.answers.codex.status, 'error')
  assert.match(turn.answers.codex.error, /exited with code 1/)

  // Only surviving members enter Stage 2 critique
  assert.deepEqual(Object.keys(turn.critiques).sort(), ['agy', 'claude'])
  assert.equal(turn.critiques.codex, undefined)

  // Synthesis succeeds with remaining 2 members; partialCost stays false because surviving members reported costs
  assert.equal(turn.synthesis.fallback, false)
  assert.equal(turn.synthesis.agreement, 88)
  assert.equal(turn.usage.total.partialCost, false)
  assert.equal(turn.usage.total.inputTokens, 2 * 420 + 2 * 310 + 600)
})

test('ask: fails cleanly when ALL vendors fail in Stage 1', async () => {
  const dbPath = makeTempDbPath()
  const events = []

  await assert.rejects(
    () => withFakeEnv({ STYX_ASK_DB: dbPath, STYX_FAKE_DOWN: 'codex' }, () =>
      ask('All down test', {
        vendors: ['codex'],
        leader: 'codex',
        emit: (ev) => events.push(ev),
      }),
    ),
    /all council members failed/i,
  )

  const errEv = events.find((e) => e.type === 'ask.error')
  assert.ok(errEv)
  assert.equal(errEv.aborted, false)

  const db = openAskDb(dbPath)
  try {
    const thread = getThread(db, errEv.threadId)
    assert.equal(thread.turns[0].status, 'error')
  } finally {
    db.close()
  }
})

test('ask: retries synthesis once on bad JSON (STYX_FAKE_BAD_SYNTHESIS=1)', async () => {
  const dbPath = makeTempDbPath()
  const events = []

  const turn = await withFakeEnv({ STYX_ASK_DB: dbPath, STYX_FAKE_BAD_SYNTHESIS: '1' }, () =>
    ask('Test bad synthesis retry', {
      vendors: ['agy', 'claude'],
      leader: 'claude',
      skipCritique: true,
      emit: (ev) => events.push(ev),
    }),
  )

  assert.equal(turn.status, 'done')
  assert.equal(turn.synthesis.fallback, false)
  assert.equal(turn.synthesis.agreement, 88)
  assert.match(turn.synthesis.answer, /## Consensus/)

  // Leader was invoked twice for synthesize (initial bad plain text + retry with parse error)
  const synthStarts = events.filter((e) => e.type === 'ask.member.start' && e.stage === 'synthesize')
  assert.equal(synthStarts.length, 2)
  assert.equal(turn.usage.byVendor.claude.stages.synthesize.calls, 2)
})

test('ask: dissent (STYX_FAKE_ASK_DISAGREE=1) and partial cost (STYX_FAKE_PARTIAL_COST=1)', async () => {
  const dbPath = makeTempDbPath()

  const turn = await withFakeEnv(
    {
      STYX_ASK_DB: dbPath,
      STYX_FAKE_ASK_DISAGREE: '1',
      STYX_FAKE_PARTIAL_COST: '1',
    },
    () =>
      ask('Should we use strict locking?', {
        vendors: ['agy', 'claude', 'codex'],
        leader: 'claude',
      }),
  )

  assert.equal(turn.status, 'done')
  // Dissent assertions
  assert.equal(turn.synthesis.agreement, 52)
  assert.equal(turn.synthesis.agreementLabel, 'medium')
  assert.match(turn.synthesis.agreementSummary, /concurrency locking/i)
  assert.deepEqual(turn.synthesis.dissent, [
    { vendor: 'codex', point: 'Prefers stricter concurrency locking from day one.' },
  ])
  assert.match(turn.critiques.codex.text, /strongly disagree/i)

  // Partial cost assertions (codex reports null costUsd, agy & claude report numeric costUsd)
  assert.equal(turn.usage.byVendor.codex.costUsd, null)
  assert.equal(turn.usage.byVendor.codex.partialCost, true)
  assert.equal(turn.usage.byVendor.agy.partialCost, false)
  assert.equal(turn.usage.byVendor.claude.partialCost, false)
  assert.equal(turn.usage.total.partialCost, true)
  assert.ok(Math.abs(turn.usage.total.costUsd - (2 * 0.0042 + 2 * 0.0031 + 0.006)) < 1e-9)
})

test('ask: cancellation via AbortController aborts slow agents promptly', async () => {
  const dbPath = makeTempDbPath()
  const events = []
  const ac = new AbortController()
  const t0 = Date.now()

  setTimeout(() => ac.abort(), 150)

  await assert.rejects(
    () =>
      withFakeEnv({ STYX_ASK_DB: dbPath, STYX_FAKE_ASK_SLOW: '15000' }, () =>
        ask('Slow question to cancel', {
          vendors: ['agy', 'claude', 'codex'],
          leader: 'claude',
          signal: ac.signal,
          emit: (ev) => events.push(ev),
        }),
      ),
    (err) => {
      assert.equal(err.aborted, true)
      return true
    },
  )

  const elapsedMs = Date.now() - t0
  assert.ok(elapsedMs < 5000, `expected prompt abort (<5s), took ${elapsedMs}ms`)

  const errEv = events.find((e) => e.type === 'ask.error')
  assert.ok(errEv)
  assert.equal(errEv.aborted, true)
  assert.equal(events.some((e) => e.type === 'ask.done'), false)

  const db = openAskDb(dbPath)
  try {
    const thread = getThread(db, errEv.threadId)
    assert.ok(thread)
    assert.equal(thread.turns[0].status, 'aborted')
  } finally {
    db.close()
  }
})

test('ask: external db handle stays open, custom turnId honored, and 2->1 survivor falls back to single synthesis', async () => {
  const dbPath = makeTempDbPath()
  const db = openAskDb(dbPath)
  const events = []

  try {
    const turn = await withFakeEnv({ STYX_FAKE_DOWN: 'codex' }, () =>
      ask('Two members where one is down', {
        vendors: ['claude', 'codex'],
        leader: 'claude',
        db,
        turnId: 'custom-turn-42',
        emit: (ev) => events.push(ev),
      }),
    )

    assert.equal(turn.id, 'custom-turn-42')
    assert.equal(turn.answers.claude.status, 'ok')
    assert.equal(turn.answers.codex.status, 'error')
    assert.deepEqual(turn.critiques, {})
    assert.equal(turn.synthesis.agreement, 100)
    assert.equal(turn.synthesis.agreementLabel, 'single')
    assert.deepEqual(events.filter((e) => e.type === 'ask.stage').map((e) => e.stage), ['blind'])

    // Caller's db handle must still be usable (not closed by ask())
    const thread = getThread(db, turn.threadId)
    assert.ok(thread)
    assert.equal(thread.turns[0].id, 'custom-turn-42')
  } finally {
    db.close()
  }
})

