import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'

// A sector entry is a path prefix (dir or file) or a glob such as src/**/*.test.js.
export const norm = (p) => p.replace(/^\.\/+/, '').replace(/\/+$/, '')
const GLOB = /[*?[\]{}]/
export const under = (rel, p) => {
  p = norm(p)
  return p === '' || p === '.' || rel === p || rel.startsWith(p + '/') || (GLOB.test(p) && (path.matchesGlob(rel, p) || path.matchesGlob(rel, p + '/**')))
}

export const loadSectors = (council) => YAML.parse(fs.readFileSync(path.join(council, 'sectors.yaml'), 'utf8')) ?? {}

export function loadGrants(council) {
  try { return JSON.parse(fs.readFileSync(path.join(council, 'grants.json'), 'utf8')) } catch { return [] }
}

// Longest prefix wins; null means the path is in no sector and open to everyone.
export function ownerOf(rel, sectors) {
  let best = null, len = -1
  for (const [v, ps] of Object.entries(sectors)) {
    for (const p of ps ?? []) if (under(rel, p) && norm(p).length > len) { best = v; len = norm(p).length }
  }
  return best
}

export function allowed(vendor, rel, sectors, grants) {
  const owner = ownerOf(rel, sectors)
  return !owner || owner === vendor || grants.some((g) => g.vendor === vendor && g.paths.some((p) => under(rel, p)))
}
