import { lazy, type ComponentType } from 'react'

// React.lazy + one automatic reload when a chunk 404s. After a deploy the old
// hashed chunk files are gone, so a tab left open from before the deploy would
// otherwise show a blank page the first time it navigates to an unvisited
// module. The sessionStorage flag stops a reload loop if the chunk is truly
// missing.
export function lazyPage<T extends ComponentType<object>>(load: () => Promise<{ default: T }>) {
  return lazy(async () => {
    try {
      const mod = await load()
      try { sessionStorage.removeItem('jag.chunkReload') } catch { /* ignore */ }
      return mod
    } catch (e) {
      let reloaded = false
      try { reloaded = sessionStorage.getItem('jag.chunkReload') === '1' } catch { /* ignore */ }
      if (!reloaded) {
        try { sessionStorage.setItem('jag.chunkReload', '1') } catch { /* ignore */ }
        window.location.reload()
        return new Promise<{ default: T }>(() => {})
      }
      throw e
    }
  })
}
