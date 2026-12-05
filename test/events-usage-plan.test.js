import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createBus } from '../src/events.js'
import { reader } from '../src/vendors.js'
import { openDb, recordUsage, sessionUsage } from '../src/db.js'
import { createSession } from '../src/run.js'

const dirs = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

function makeRepo(prefix = 'styx-ev-') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(repo)
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  return repo
}

test('#35: createBus isolates subscriber errors and supports unsubscribe', () => {
  const b = createBus()
  const got = []
  const u1 = b.subscribe(() => { throw new Error('boom') })
  const u2 = b.subscribe((e) => got.push(e.type))
  assert.equal(b.size, 2)
  b.emit({ type: 'ping' })
  assert.deepEqual(got, ['ping'])
  u1(); u2()
  assert.equal(b.size, 0)
  b.emit({ type: 'ignored' })
  assert.deepEqual(got, ['ping'])
})

test('#27: reader() extracts normalized usage for claude, codex, agy, opencode and styx_usage', () => {
  const c = reader('claude')({ type: 'result', result: 'ok', total_cost_usd: 0.025, usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 500 } })
  assert.equal(c.usage.costUsd, 0.025)
  assert.equal(c.usage.inputTokens, 1200)
  assert.equal(c.usage.outputTokens, 300)
  assert.equal(c.usage.cacheReadTokens, 500)
  assert.equal(c.usage.cumulative, true)

  const x = reader('codex')({ type: 'turn.completed', usage: { input_tokens: 800, output_tokens: 200, cached_input_tokens: 100, reasoning_output_tokens: 50 } })
  assert.equal(x.usage.inputTokens, 800)
  assert.equal(x.usage.cacheReadTokens, 100)
  assert.equal(x.usage.reasoningTokens, 50)
  assert.equal(x.usage.costUsd, null)

  const o = reader('opencode')({ type: 'step_finish', part: { cost: 0.012, modelID: 'deepseek/r1', tokens: { input: 600, output: 150, cache: { read: 20, write: 10 } } } })
  assert.equal(o.usage.costUsd, 0.012)
  assert.equal(o.usage.inputTokens, 600)
  assert.equal(o.usage.cacheReadTokens, 20)
  assert.equal(o.usage.cacheWriteTokens, 10)

  const a = reader('agy')({ event: 'result', result: { status: 'SUCCESS', response: 'hi', usage: { prompt_tokens: 500, completion_tokens: 120 }, cost_usd: 0.009 } })
  assert.equal(a.usage.inputTokens, 500)
  assert.equal(a.usage.outputTokens, 120)
  assert.equal(a.usage.costUsd, 0.009)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-usage-db-'))
  dirs.push(dir)
  const db = openDb(dir)
  recordUsage(db, { session: 's1', round: 1, vendor: 'claude', role: 'exec', inputTokens: 1000, outputTokens: 250, costUsd: 0.02, durationMs: 1200 })
  recordUsage(db, { session: 's1', round: 1, vendor: 'codex', role: 'exec', inputTokens: 500, outputTokens: 100, costUsd: null, durationMs: 800 })
  const agg = sessionUsage(db, 's1')
  assert.equal(agg.total.inputTokens, 1500)
  assert.equal(agg.total.outputTokens, 350)
  assert.equal(agg.total.costUsd, 0.02)
  assert.equal(agg.total.partialCost, true)
  assert.equal(agg.byVendor.claude.costUsd, 0.02)
  assert.equal(agg.byVendor.codex.costUsd, null)
})

test('#35/#26/#27: createSession emits events, supports plan edit/accept/reject and records usage', async () => {
  const prevFake = process.env.STYX_FAKE
  const prevR1 = process.env.STYX_FAKE_APPROVE_R1
  const prevUsage = process.env.STYX_FAKE_USAGE
  process.env.STYX_FAKE = '1'
  process.env.STYX_FAKE_APPROVE_R1 = '1'
  process.env.STYX_FAKE_USAGE = '1'
  try {
    // 1. Edit once, then accept via decidePlan()
    const repo = makeRepo('styx-plan-edit-')
    const events = []
    let editedOnce = false
    const ctrl = createSession('Build widget', {
      leader: 'claude', vendors: ['agy', 'claude'], cwd: repo,
      autoApprove: true, checked: true, awaitPlanApproval: true,
      interactive: false, attachTerminal: false,
    })
    ctrl.subscribe((ev) => {
      events.push(ev)
      if (ev.type === 'plan' && ev.status === 'pending-approval') {
        if (!editedOnce) {
          editedOnce = true
          ctrl.decidePlan('edit', 'Add extra docs section')
        } else {
          ctrl.decidePlan('accept')
        }
      }
    })
    const ok = await ctrl.promise
    assert.equal(ok, true)
    assert.ok(events.some((e) => e.type === 'plan' && e.status === 'revised' && e.note === 'Add extra docs section'))
    assert.ok(events.some((e) => e.type === 'plan' && e.status === 'locked'))
    assert.ok(events.some((e) => e.type === 'usage' && e.vendor === 'claude' && e.costUsd > 0))
    const end = events.find((e) => e.type === 'session-end')
    assert.equal(end.status, 'approved')
    assert.equal(end.ok, true)
    assert.ok(end.usage.total.turns >= 2)

    // Replay works with afterSeq
    const replayed = []
    ctrl.subscribe((ev) => replayed.push(ev), { replay: true, afterSeq: end.seq - 2 })
    assert.equal(replayed.length, 2)
    assert.equal(replayed.at(-1).type, 'session-end')

    // 2. Reject plan ends session cleanly with status 'rejected'
    const repo2 = makeRepo('styx-plan-reject-')
    const events2 = []
    const ctrl2 = createSession('Reject me', {
      leader: 'claude', vendors: ['agy', 'claude'], cwd: repo2,
      autoApprove: true, checked: true, awaitPlanApproval: true,
      interactive: false, attachTerminal: false,
    })
    ctrl2.subscribe((ev) => {
      events2.push(ev)
      if (ev.type === 'plan' && ev.status === 'pending-approval') ctrl2.decidePlan('reject')
    })
    const ok2 = await ctrl2.promise
    assert.equal(ok2, false)
    assert.equal(events2.find((e) => e.type === 'session-end').status, 'rejected')
    assert.equal(openDb(path.join(repo2, '.council')).prepare('SELECT status FROM sessions').get().status, 'rejected')
  } finally {
    if (prevFake === undefined) delete process.env.STYX_FAKE; else process.env.STYX_FAKE = prevFake
    if (prevR1 === undefined) delete process.env.STYX_FAKE_APPROVE_R1; else process.env.STYX_FAKE_APPROVE_R1 = prevR1
    if (prevUsage === undefined) delete process.env.STYX_FAKE_USAGE; else process.env.STYX_FAKE_USAGE = prevUsage
  }
})
