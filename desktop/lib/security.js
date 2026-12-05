// Origin and external-URL allowlist checks for the Electron shell.

function parsePort(port) {
  if (typeof port === 'number') {
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
  }
  if (typeof port === 'string' && /^\d+$/.test(port)) {
    const n = Number(port)
    return n >= 1 && n <= 65535 ? n : null
  }
  return null
}

export function isServerOrigin(url, port) {
  const expectedPort = parsePort(port)
  if (!expectedPort || typeof url !== 'string' || !url.trim()) return false

  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }

  if (parsed.protocol !== 'http:') return false
  if (parsed.username || parsed.password) return false
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false

  const effectivePort = parsed.port || '80'
  return effectivePort === String(expectedPort)
}

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '0.0.0.0' || host === '::' || host === '::1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true
  // IPv4-mapped IPv6 loopback and unspecified address (dotted-quad and URL-normalized hex forms)
  if (/^::ffff:(?:0\.0\.0\.0|0:0|127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(host)) return true
  if (/^0+:0+:0+:0+:0+:0+:0+:[01]$/.test(host)) return true
  return false
}

export function isSafeExternalUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false

  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  if (!parsed.hostname) return false
  if (isLoopbackHost(parsed.hostname)) return false
  return true
}
