// Minimal dependency-free event bus shared by Styx core, terminal renderer, CLI and styx serve.
export function createBus() {
  const subs = new Set()
  return {
    get size() { return subs.size },
    subscribe(fn) {
      subs.add(fn)
      return () => { subs.delete(fn) }
    },
    emit(ev) {
      for (const fn of [...subs]) {
        try { fn(ev) } catch {}
      }
    },
  }
}

export const bus = createBus()
