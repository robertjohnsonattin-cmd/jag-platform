// Per-browser UI conveniences (pinned nav items, last-used expense entity,
// remembered GL accounts…). Never business data — anything here can vanish
// (private window, cleared site data) and the app must still work, so every
// read falls back to the default and every write swallows errors.

const PREFIX = 'jag.'

export function getPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key)
    return raw === null ? fallback : (JSON.parse(raw) as T)
  } catch {
    return fallback
  }
}

export function setPref<T>(key: string, value: T): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value))
  } catch {
    // storage blocked/full — preference just won't persist
  }
}

/** Increment a usage counter in a `{ [id]: count }` map; used to float frequent choices to the front. */
export function bumpUsage(key: string, id: string): void {
  const counts = getPref<Record<string, number>>(key, {})
  counts[id] = (counts[id] ?? 0) + 1
  setPref(key, counts)
}

/** Ids from `defaults`, most-used first (ties keep their original order). */
export function byUsage(key: string, defaults: readonly string[]): string[] {
  const counts = getPref<Record<string, number>>(key, {})
  return [...defaults].sort((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0))
}

/** Local-date YYYY-MM-DD (NOT toISOString, which is UTC and is already tomorrow after 8pm in Trinidad). */
export function localISODate(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}
