// Lifecycle management for the loopback Styx web server child process.
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

const MAX_STDERR_LINES = 50

function killProcessGroup(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (err) {
      if (err?.code === 'ESRCH') return
    }
  }
  try {
    child.kill(signal)
  } catch {}
}

function waitWithTimeout(promise, ms) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
    timer.unref?.()
  })
  return Promise.race([
    promise.then(() => 'done'),
    timeout,
  ]).finally(() => clearTimeout(timer))
}

function parseReadyLine(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  let obj
  try {
    obj = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!obj || obj.ready !== true) return null
  if (typeof obj.port !== 'number' || !Number.isInteger(obj.port) || obj.port < 1 || obj.port > 65535) {
    return null
  }
  const host = typeof obj.host === 'string' && obj.host ? obj.host : '127.0.0.1'
  const url = typeof obj.url === 'string' && obj.url ? obj.url : `http://${host}:${obj.port}`
  return { host, port: obj.port, url }
}

export function startStyxServer({
  nodeBin,
  styxBin,
  env = process.env,
  token,
  timeoutMs = 10000,
  shutdownHttpTimeoutMs = 2000,
  shutdownGraceMs = 6000,
} = {}) {
  if (!nodeBin || typeof nodeBin !== 'string') {
    return Promise.reject(new Error('startStyxServer requires nodeBin'))
  }
  if (!styxBin || typeof styxBin !== 'string') {
    return Promise.reject(new Error('startStyxServer requires styxBin'))
  }

  const resolvedToken = token || crypto.randomBytes(24).toString('hex')
  const childEnv = { ...env, STYX_SERVE_TOKEN: resolvedToken }
  const args = ['--no-warnings', styxBin, 'serve', '--host', '127.0.0.1', '--port', '0', '--json']

  const child = spawn(nodeBin, args, {
    env: childEnv,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const stderrLines = []
  let stderrBuf = ''
  const pushStderr = (chunk) => {
    stderrBuf += chunk
    const parts = stderrBuf.split(/\r?\n/)
    stderrBuf = parts.pop() ?? ''
    for (const line of parts) {
      stderrLines.push(line)
      if (stderrLines.length > MAX_STDERR_LINES) stderrLines.shift()
    }
  }
  const flushStderr = () => {
    if (stderrBuf) {
      stderrLines.push(stderrBuf)
      if (stderrLines.length > MAX_STDERR_LINES) stderrLines.shift()
      stderrBuf = ''
    }
  }
  const formatStderr = () => {
    flushStderr()
    return stderrLines.length ? `\nServer stderr:\n${stderrLines.join('\n')}` : ''
  }

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', pushStderr)

  let ready = false
  let shuttingDown = false
  let exited = false
  let unexpectedExitInfo = null
  const unexpectedListeners = new Set()

  let resolveExit
  const exitPromise = new Promise((resolve) => { resolveExit = resolve })

  child.once('exit', (code, signal) => {
    exited = true
    flushStderr()
    resolveExit({ code, signal })
    if (ready && !shuttingDown) {
      unexpectedExitInfo = { code, signal, stderr: [...stderrLines] }
      for (const fn of unexpectedListeners) {
        try { fn(unexpectedExitInfo) } catch {}
      }
    }
  })

  return new Promise((resolve, reject) => {
    let settled = false
    let stdoutBuf = ''

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      shuttingDown = true
      killProcessGroup(child, 'SIGKILL')
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for Styx server readiness.${formatStderr()}`))
    }, timeoutMs)
    timer.unref?.()

    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }

    child.once('error', (err) => {
      fail(new Error(`Failed to spawn Styx server: ${err.message}${formatStderr()}`))
    })

    child.once('exit', (code, signal) => {
      if (!settled) {
        fail(new Error(`Styx server exited before ready (code=${code}, signal=${signal}).${formatStderr()}`))
      }
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (settled) return
      stdoutBuf += chunk
      const lines = stdoutBuf.split(/\r?\n/)
      stdoutBuf = lines.pop() ?? ''
      for (const line of lines) {
        const info = parseReadyLine(line)
        if (!info) continue
        settled = true
        ready = true
        clearTimeout(timer)

        let shutdownPromise = null
        const shutdown = () => {
          if (shutdownPromise) return shutdownPromise
          shuttingDown = true
          shutdownPromise = (async () => {
            if (exited) return

            // 1. Ask server to shut down gracefully over authenticated loopback endpoint.
            const httpShutdown = fetch(`http://127.0.0.1:${info.port}/api/shutdown`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${resolvedToken}`,
                Connection: 'close',
              },
              signal: AbortSignal.timeout(shutdownHttpTimeoutMs),
            }).catch(() => {})

            await Promise.race([httpShutdown, exitPromise])
            if (exited) return
            await waitWithTimeout(exitPromise, Math.min(2000, shutdownGraceMs))
            if (exited) return

            // 2. Send SIGTERM and wait up to shutdownGraceMs.
            try { child.kill('SIGTERM') } catch {}
            const sigtermResult = await waitWithTimeout(exitPromise, shutdownGraceMs)
            if (exited || sigtermResult === 'done') return

            // 3. Escalate to process-group SIGKILL.
            killProcessGroup(child, 'SIGKILL')
            await waitWithTimeout(exitPromise, 2000)
          })()
          return shutdownPromise
        }

        const onUnexpectedExit = (fn) => {
          if (typeof fn !== 'function') return () => {}
          unexpectedListeners.add(fn)
          if (unexpectedExitInfo) {
            queueMicrotask(() => {
              if (unexpectedListeners.has(fn)) fn(unexpectedExitInfo)
            })
          }
          return () => unexpectedListeners.delete(fn)
        }

        resolve({
          child,
          host: info.host,
          port: info.port,
          url: info.url,
          token: resolvedToken,
          getStderr: () => {
            flushStderr()
            return [...stderrLines]
          },
          shutdown,
          onUnexpectedExit,
        })
        return
      }
    })
  })
}
