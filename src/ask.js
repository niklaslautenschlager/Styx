import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openAskDb } from './db.js'
import { spawnAgent } from './run.js'
import { parseJson, VENDORS, installed } from './util.js'

const parseJsonCol = (raw, fallback = null) => {
  if (!raw) return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

const makeId = () =>
  `${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}-${crypto.randomBytes(3).toString('hex')}`

function cleanUrl(raw) {
  let u = String(raw ?? '').trim()
  u = u.replace(/[.,;:!?'"\]}>]+$/, '')
  while (u.endsWith(')')) {
    const opens = (u.match(/\(/g) || []).length
    const closes = (u.match(/\)/g) || []).length
    if (closes > opens) u = u.slice(0, -1).replace(/[.,;:!?'"\]}>]+$/, '')
    else break
  }
  if (!/^https?:\/\//i.test(u)) return null
  try {
    const parsed = new URL(u)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return u
  } catch {
    return null
  }
}

function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase()
  } catch {
    return ''
  }
}

// Extract deduplicated { url, title } from markdown links [title](https://...) and bare https://... URLs.
export function extractUrls(text) {
  if (typeof text !== 'string' || !text) return []
  const byUrl = new Map()
  const add = (rawUrl, rawTitle = '') => {
    const url = cleanUrl(rawUrl)
    if (!url) return
    const title = String(rawTitle ?? '').trim()
    const existing = byUrl.get(url)
    if (!existing) byUrl.set(url, { url, title })
    else if (!existing.title && title) existing.title = title
  }
  const re = /\[([^\]]*)\]\((https?:\/\/(?:[^\s()]+|\([^\s()]*\))+)\)|(https?:\/\/[^\s<>[\]"'`]+)/gi
  for (const m of text.matchAll(re)) {
    if (m[2]) add(m[2], m[1])
    else if (m[3]) add(m[3], '')
  }
  return [...byUrl.values()]
}

function dedupeSimpleSources(list) {
  const byUrl = new Map()
  for (const item of list) {
    const rawUrl = typeof item === 'string' ? item : item?.url
    const url = cleanUrl(rawUrl)
    if (!url) continue
    const title = typeof item === 'object' && typeof item?.title === 'string' ? item.title.trim() : ''
    const existing = byUrl.get(url)
    if (!existing) byUrl.set(url, { url, title })
    else if (!existing.title && title) existing.title = title
  }
  return [...byUrl.values()]
}

// Parse Leader synthesis JSON { answer, agreement, agreement_summary, dissent, sources }.
export function parseSynthesis(text, vendors = []) {
  const d = parseJson(String(text ?? ''))
  if (!d || typeof d !== 'object' || Array.isArray(d)) {
    return { ok: false, error: 'could not parse a JSON object from your reply' }
  }
  if (typeof d.answer !== 'string' || !d.answer.trim()) {
    return { ok: false, error: 'missing non-empty "answer" string' }
  }
  const agreement = typeof d.agreement === 'number' && Number.isFinite(d.agreement)
    ? Math.round(Math.max(0, Math.min(100, d.agreement)))
    : null
  const agreementLabel = agreement === null ? 'unknown'
    : agreement >= 80 ? 'high'
    : agreement >= 50 ? 'medium'
    : 'low'
  const rawSummary = d.agreement_summary ?? d.agreementSummary
  const agreementSummary = typeof rawSummary === 'string' ? rawSummary.trim() : ''

  const vendorLookup = new Map((vendors ?? []).map((v) => [String(v).toLowerCase(), v]))
  const dissent = []
  if (Array.isArray(d.dissent)) {
    for (const item of d.dissent) {
      if (!item || typeof item !== 'object') continue
      const rawVendor = typeof item.vendor === 'string' ? item.vendor.trim() : ''
      const rawPoint = typeof item.point === 'string' ? item.point.trim() : ''
      if (!rawVendor || !rawPoint) continue
      const vendor = vendorLookup.get(rawVendor.toLowerCase()) ?? rawVendor
      dissent.push({ vendor, point: rawPoint })
    }
  }

  const sources = Array.isArray(d.sources) ? dedupeSimpleSources(d.sources) : []

  return {
    ok: true,
    synthesis: {
      answer: d.answer.trim(),
      agreement,
      agreementLabel,
      agreementSummary,
      dissent,
      sources,
    },
  }
}

function hydrateTurn(row) {
  return {
    id: row.id,
    threadId: row.thread_id,
    seq: row.seq,
    question: row.question,
    vendors: parseJsonCol(row.vendors, []),
    leader: row.leader,
    quick: !!row.quick,
    skipCritique: !!row.skip_critique,
    status: row.status,
    answers: parseJsonCol(row.answers, {}),
    critiques: parseJsonCol(row.critiques, {}),
    synthesis: parseJsonCol(row.synthesis, null),
    sources: parseJsonCol(row.sources, []),
    usage: parseJsonCol(row.usage, null),
    error: row.error ?? null,
    created: row.created,
  }
}

export function listThreads(db, limit = 50) {
  const rows = db.prepare(`
    SELECT t.id, t.title, t.vendors, t.leader, t.created, t.updated,
           (SELECT COUNT(*) FROM ask_turns WHERE thread_id = t.id) AS turn_count
    FROM ask_threads t
    ORDER BY t.updated DESC, t.rowid DESC
    LIMIT ?
  `).all(limit)
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    vendors: parseJsonCol(r.vendors, []),
    leader: r.leader,
    turnCount: r.turn_count,
    created: r.created,
    updated: r.updated,
  }))
}

export function getThread(db, threadId) {
  const t = db.prepare('SELECT id, title, vendors, leader, created, updated FROM ask_threads WHERE id = ?').get(threadId)
  if (!t) return null
  const turns = db.prepare('SELECT * FROM ask_turns WHERE thread_id = ? ORDER BY seq ASC').all(threadId)
  return {
    id: t.id,
    title: t.title,
    vendors: parseJsonCol(t.vendors, []),
    leader: t.leader,
    created: t.created,
    updated: t.updated,
    turns: turns.map(hydrateTurn),
  }
}

export function deleteThread(db, threadId) {
  db.prepare('DELETE FROM ask_turns WHERE thread_id = ?').run(threadId)
  const res = db.prepare('DELETE FROM ask_threads WHERE id = ?').run(threadId)
  return res.changes > 0
}

export function latestThreadId(db) {
  const row = db.prepare('SELECT id FROM ask_threads ORDER BY updated DESC, rowid DESC LIMIT 1').get()
  return row?.id ?? null
}

function buildHistoryContext(priorRows) {
  if (!priorRows.length) return ''
  const entries = priorRows.map((r) => {
    const syn = parseJsonCol(r.synthesis, null)
    const ans = (syn?.answer || '').trim()
    const snippet = ans.length > 800 ? ans.slice(0, 800) + '…' : ans
    return `Q${r.seq}: ${r.question}\nA${r.seq}: ${snippet}`
  })
  return `Prior conversation:\n${entries.join('\n\n')}\n\n`
}

function blindPrompt(v, question, history) {
  return (
    `You are ${v}, a member of the Styx council answering a user's question independently (blind — you have not seen other members' answers yet).\n\n` +
    `${history}Question:\n${question}\n\n` +
    'Give a clear, thorough, well-structured answer. Use web search if helpful for up-to-date facts, and cite URLs as markdown links [Title](https://...).'
  )
}

function critiquePrompt(v, question, history, answers, answered) {
  const others = answered
    .filter((o) => o !== v)
    .map((o) => `--- ${o} ---\n${answers[o].text}`)
    .join('\n\n')
  return (
    `You are ${v} on the Styx council, now in the peer-critique round.\n\n` +
    `${history}Question:\n${question}\n\n` +
    `Your initial answer:\n${answers[v].text}\n\n` +
    `Other members' answers:\n\n${others}\n\n` +
    'Critique the other answers concisely: point out what they got right, any factual errors, omissions, or trade-offs you disagree with, and whether you would revise anything in your own answer.'
  )
}

function synthesizePrompt(synthVendor, question, history, answers, critiques, answered) {
  const ansBlock = answered
    .map((v) => `--- ${v} (answer) ---\n${answers[v].text}`)
    .join('\n\n')
  const critEntries = answered.filter((v) => critiques[v]?.status === 'ok' && critiques[v].text)
  const critBlock = critEntries.length
    ? `\n\nPeer critiques:\n\n${critEntries.map((v) => `--- ${v} (critique) ---\n${critiques[v].text}`).join('\n\n')}`
    : ''
  return (
    `You are ${synthVendor}, Council Leader synthesizing the council's answers for the user.\n\n` +
    `${history}Question:\n${question}\n\n` +
    `Council answers:\n\n${ansBlock}${critBlock}\n\n` +
    'Synthesize the best, unified answer combining the strongest points from all members. ' +
    'Score how closely the members agreed (0-100), explain the agreement in one sentence, note any meaningful dissent, and list key reference URLs.\n' +
    'Reply with ONLY a JSON object in a ```json block:\n' +
    '{"answer": "<markdown answer>", "agreement": 0-100, "agreement_summary": "<one sentence>", "dissent": [{"vendor": "<name>", "point": "<disagreement>"}], "sources": [{"title": "<title>", "url": "https://..."}]}'
  )
}

function makeEmptyBucket() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: null,
    partialCost: false,
    durationMs: 0,
  }
}

function addUsageTo(bucket, u, durationMs, ok) {
  bucket.durationMs += durationMs || 0
  if (u) {
    bucket.inputTokens += u.inputTokens || 0
    bucket.outputTokens += u.outputTokens || 0
    bucket.cacheReadTokens += u.cacheReadTokens || 0
    bucket.cacheWriteTokens += u.cacheWriteTokens || 0
    bucket.reasoningTokens += u.reasoningTokens || 0
    if (typeof u.costUsd === 'number' && Number.isFinite(u.costUsd)) {
      bucket.costUsd = (bucket.costUsd ?? 0) + u.costUsd
    } else {
      bucket.partialCost = true
    }
    if (u.model && 'model' in bucket) bucket.model = u.model
  } else if (ok) {
    bucket.partialCost = true
  }
}

function makeTitle(question) {
  const one = question.replace(/\s+/g, ' ').trim()
  return one.length > 80 ? one.slice(0, 79) + '…' : one
}

export async function ask(question, opts = {}) {
  const q = String(question ?? '').trim()
  if (!q) throw new Error('question is required')

  const {
    vendors: rawVendors,
    leader: rawLeader,
    quick = false,
    skipCritique = false,
    threadId: inputThreadId = null,
    timeout = 180e3,
    effort,
    opencodeModel,
    signal = null,
    emit = null,
    db: externalDb = null,
    dbPath = null,
    turnId: inputTurnId = null,
  } = opts

  const db = externalDb ?? (dbPath ? openAskDb(dbPath) : openAskDb())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-ask-'))

  const existingThread = inputThreadId
    ? db.prepare('SELECT id, title, vendors, leader FROM ask_threads WHERE id = ?').get(inputThreadId)
    : null

  const defaultVendors = existingThread
    ? parseJsonCol(existingThread.vendors, [])
    : (process.env.STYX_FAKE ? ['agy', 'claude', 'codex'] : VENDORS.filter(installed))

  let vendors = [...new Set(rawVendors ?? defaultVendors)]
  if (!vendors.length) {
    fs.rmSync(dir, { recursive: true, force: true })
    if (!externalDb) db.close()
    throw new Error('at least one vendor is required')
  }
  const unknown = vendors.filter((v) => !VENDORS.includes(v))
  if (unknown.length) {
    fs.rmSync(dir, { recursive: true, force: true })
    if (!externalDb) db.close()
    throw new Error(`unknown vendor(s): ${unknown.join(', ')}`)
  }

  const leader = rawLeader
    ?? (existingThread && vendors.includes(existingThread.leader) ? existingThread.leader : null)
    ?? (vendors.includes('claude') ? 'claude' : vendors[0])

  if (!vendors.includes(leader)) {
    fs.rmSync(dir, { recursive: true, force: true })
    if (!externalDb) db.close()
    throw new Error(`leader "${leader}" must be one of the vendors (${vendors.join(', ')})`)
  }

  if (quick && vendors.length > 2) {
    vendors = [leader, ...vendors.filter((v) => v !== leader).slice(0, 1)]
  }

  const threadId = inputThreadId || makeId()
  const turnId = inputTurnId || makeId()
  const now = new Date().toISOString()

  const priorRows = existingThread
    ? db.prepare("SELECT seq, question, synthesis FROM ask_turns WHERE thread_id = ? AND status = 'done' ORDER BY seq DESC LIMIT 6").all(threadId).reverse()
    : []
  const history = buildHistoryContext(priorRows)

  if (!existingThread) {
    db.prepare('INSERT INTO ask_threads(id, title, vendors, leader, created, updated) VALUES (?, ?, ?, ?, ?, ?)')
      .run(threadId, makeTitle(q), JSON.stringify(vendors), leader, now, now)
  } else {
    db.prepare('UPDATE ask_threads SET updated = ? WHERE id = ?').run(now, threadId)
  }

  const prevSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ask_turns WHERE thread_id = ?').get(threadId).m
  const seq = prevSeq + 1

  db.prepare(`INSERT INTO ask_turns(id, thread_id, seq, question, vendors, leader, quick, skip_critique, status, created)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(turnId, threadId, seq, q, JSON.stringify(vendors), leader, quick ? 1 : 0, skipCritique ? 1 : 0, 'running', now)

  const send = (type, payload = {}) => {
    try { emit?.({ type, threadId, turnId, ts: Date.now(), ...payload }) } catch {}
  }

  const usage = {
    total: makeEmptyBucket(),
    byVendor: {},
  }
  const recordUsage = (vendor, stage, u, durationMs, ok) => {
    const vEntry = usage.byVendor[vendor] ??= { ...makeEmptyBucket(), model: null, stages: {} }
    const sEntry = vEntry.stages[stage] ??= { ...makeEmptyBucket(), model: null, calls: 0 }
    sEntry.calls += 1
    addUsageTo(sEntry, u, durationMs, ok)
    addUsageTo(vEntry, u, durationMs, ok)
    addUsageTo(usage.total, u, durationMs, ok)
  }

  const sourceMap = new Map()
  const addSources = (list, vendor) => {
    for (const item of list ?? []) {
      const rawUrl = typeof item === 'string' ? item : item?.url
      const url = cleanUrl(rawUrl)
      if (!url) continue
      const title = typeof item === 'object' && typeof item?.title === 'string' ? item.title.trim() : ''
      let entry = sourceMap.get(url)
      if (!entry) {
        entry = { url, title, domain: domainOf(url), citedBy: new Set() }
        sourceMap.set(url, entry)
      } else if (!entry.title && title) {
        entry.title = title
      }
      if (vendor) entry.citedBy.add(vendor)
    }
  }
  const mergedSources = () =>
    [...sourceMap.values()].map((s) => ({
      url: s.url,
      title: s.title,
      domain: s.domain,
      citedBy: [...s.citedBy],
    }))

  const answers = {}
  const critiques = {}
  let synthesis = null

  const runMember = async (stage, vendor, role, prompt) => {
    send('ask.member.start', { stage, vendor })
    const t0 = Date.now()
    try {
      const res = await spawnAgent(vendor, role, prompt, {
        worktree: dir,
        council: dir,
        session: turnId,
        timeout,
        effort,
        opencodeModel,
        signal,
        emit: () => {},
        quietDone: true,
        onLine: (text, dim) => send('ask.member.delta', { stage, vendor, text, dim }),
      })
      const ok = res.code === 0 && !!res.text.trim()
      const errMsg = ok
        ? null
        : res.code === null
          ? `timed out after ${Math.round(timeout / 1000)}s`
          : res.code
            ? `exited with code ${res.code}${res.errorLine ? `: ${res.errorLine.slice(0, 200)}` : ''}`
            : 'gave no answer'
      const text = ok ? res.text.trim() : ''
      const toolSources = Array.isArray(res.sources) ? res.sources : []
      const textSources = ok && stage !== 'synthesize' ? extractUrls(text) : []
      const memberSources = dedupeSimpleSources([...toolSources, ...textSources])
      addSources(toolSources, vendor)
      if (stage !== 'synthesize') addSources(textSources, vendor)
      recordUsage(vendor, stage, res.usage, res.durationMs, ok)
      send('ask.member.done', {
        stage,
        vendor,
        status: ok ? 'ok' : 'error',
        text,
        ...(errMsg ? { error: errMsg } : {}),
        sources: memberSources,
        usage: res.usage,
        durationMs: res.durationMs,
      })
      return {
        vendor,
        status: ok ? 'ok' : 'error',
        text,
        ...(errMsg ? { error: errMsg } : {}),
        sources: memberSources,
        usage: res.usage,
        durationMs: res.durationMs,
      }
    } catch (e) {
      if (signal?.aborted || e?.message === 'stopped') throw e
      const durationMs = Date.now() - t0
      const errMsg = e?.message || 'unknown error'
      recordUsage(vendor, stage, null, durationMs, false)
      send('ask.member.done', {
        stage,
        vendor,
        status: 'error',
        text: '',
        error: errMsg,
        sources: [],
        usage: null,
        durationMs,
      })
      return {
        vendor,
        status: 'error',
        text: '',
        error: errMsg,
        sources: [],
        usage: null,
        durationMs,
      }
    }
  }

  const runParallel = async (items, fn) => {
    const settled = await Promise.allSettled(items.map(fn))
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', aborted: true })
    const stopped = settled.find((s) => s.status === 'rejected')
    if (stopped) throw stopped.reason
    return settled.map((s) => s.value)
  }

  try {
    send('ask.started', { question: q, vendors, leader, quick: !!quick, skipCritique: !!skipCritique, seq })
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError', aborted: true })

    // Stage 1: Blind answers
    send('ask.stage', { stage: 'blind', vendors })
    const blindResults = await runParallel(vendors, (v) =>
      runMember('blind', v, 'ask', blindPrompt(v, q, history)),
    )
    for (const r of blindResults) {
      const { vendor, ...rest } = r
      answers[vendor] = rest
    }
    const answered = vendors.filter((v) => answers[v].status === 'ok')
    if (!answered.length) {
      throw new Error(`all council members failed to answer: ${vendors.map((v) => `${v} (${answers[v].error})`).join('; ')}`)
    }

    // Stage 2: Peer critique
    if (!skipCritique && answered.length >= 2) {
      send('ask.stage', { stage: 'critique', vendors: answered })
      const critiqueResults = await runParallel(answered, (v) =>
        runMember('critique', v, 'critique', critiquePrompt(v, q, history, answers, answered)),
      )
      for (const r of critiqueResults) {
        const { vendor, ...rest } = r
        critiques[vendor] = rest
      }
    }

    // Stage 3: Synthesis
    if (answered.length === 1) {
      const sole = answered[0]
      synthesis = {
        answer: answers[sole].text,
        agreement: 100,
        agreementLabel: 'single',
        agreementSummary: `Answered by ${sole} alone.`,
        dissent: [],
        sources: answers[sole].sources,
        synthesizer: sole,
        fallback: false,
      }
    } else {
      const synthVendor = answered.includes(leader) ? leader : answered[0]
      send('ask.stage', { stage: 'synthesize', vendors: [synthVendor] })
      const basePrompt = synthesizePrompt(synthVendor, q, history, answers, critiques, answered)
      let synthRes = await runMember('synthesize', synthVendor, 'synthesize', basePrompt)
      let parsed = synthRes.status === 'ok'
        ? parseSynthesis(synthRes.text, answered)
        : { ok: false, error: synthRes.error || 'synthesis failed' }

      if (!parsed.ok) {
        const retryPrompt = `${basePrompt}\n\nYour previous reply was not usable: ${parsed.error}. Reply with ONLY the JSON object in a \`\`\`json block.`
        const retryRes = await runMember('synthesize', synthVendor, 'synthesize', retryPrompt)
        if (retryRes.status === 'ok') {
          const retryParsed = parseSynthesis(retryRes.text, answered)
          if (retryParsed.ok) {
            parsed = retryParsed
            synthRes = retryRes
          } else {
            if (retryRes.text) synthRes = retryRes
            parsed = retryParsed
          }
        }
      }

      if (parsed.ok) {
        addSources(parsed.synthesis.sources, synthVendor)
        addSources(extractUrls(parsed.synthesis.answer), synthVendor)
        synthesis = {
          ...parsed.synthesis,
          synthesizer: synthVendor,
          fallback: false,
        }
      } else {
        const fallbackText = synthRes.text || answered.map((v) => `### ${v}\n\n${answers[v].text}`).join('\n\n')
        addSources(extractUrls(fallbackText), synthVendor)
        synthesis = {
          answer: fallbackText,
          agreement: null,
          agreementLabel: 'unknown',
          agreementSummary: '',
          dissent: [],
          sources: [],
          synthesizer: synthVendor,
          fallback: true,
          parseError: parsed.error,
        }
      }
    }

    const sources = mergedSources()
    const result = {
      id: turnId,
      threadId,
      seq,
      question: q,
      vendors,
      leader,
      quick: !!quick,
      skipCritique: !!skipCritique,
      status: 'done',
      answers,
      critiques,
      synthesis,
      sources,
      usage,
      created: now,
    }

    const finishedAt = new Date().toISOString()
    db.prepare(`UPDATE ask_turns
      SET status = ?, answers = ?, critiques = ?, synthesis = ?, sources = ?, usage = ?
      WHERE id = ?`)
      .run(
        'done',
        JSON.stringify(answers),
        JSON.stringify(critiques),
        JSON.stringify(synthesis),
        JSON.stringify(sources),
        JSON.stringify(usage),
        turnId,
      )
    db.prepare('UPDATE ask_threads SET updated = ? WHERE id = ?').run(finishedAt, threadId)

    send('ask.done', { turn: result })
    return result
  } catch (err) {
    const aborted = !!signal?.aborted || err?.message === 'stopped' || err?.name === 'AbortError'
    const status = aborted ? 'aborted' : 'error'
    const errorMsg = aborted ? 'aborted' : (err?.message || String(err))
    try {
      const finishedAt = new Date().toISOString()
      db.prepare(`UPDATE ask_turns
        SET status = ?, answers = ?, critiques = ?, synthesis = ?, sources = ?, usage = ?, error = ?
        WHERE id = ?`)
        .run(
          status,
          JSON.stringify(answers),
          JSON.stringify(critiques),
          synthesis ? JSON.stringify(synthesis) : null,
          JSON.stringify(mergedSources()),
          JSON.stringify(usage),
          errorMsg,
          turnId,
        )
      db.prepare('UPDATE ask_threads SET updated = ? WHERE id = ?').run(finishedAt, threadId)
    } catch {}
    send('ask.error', { error: errorMsg, aborted })
    if (aborted) {
      const abortErr = new Error('aborted')
      abortErr.name = 'AbortError'
      abortErr.aborted = true
      throw abortErr
    }
    throw err
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    if (!externalDb) {
      try { db.close() } catch {}
    }
  }
}
