import { registerHooks } from 'node:module'

// The in-process Electron fixtures act as the MCP client of a real foreground tab.
// Expose its normal tag to the test in this process only, without a production IPC.
export async function loadReviewerTestHost() {
  const entry = new URL('../dist/src/main/main.js', import.meta.url).href
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      if (url !== entry) return result
      return { ...result, source: Buffer.from(result.source).toString() + '\nexport { meetingTabTag }\n' }
    },
  })
  try {
    const { meetingTabTag } = await import(entry)
    return (url, id) => {
      if (!id) throw new Error('Missing foreground test tab')
      return url + '?tab=' + meetingTabTag(id)
    }
  } finally { hook.deregister() }
}
