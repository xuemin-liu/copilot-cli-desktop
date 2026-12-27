import { registerHooks } from 'node:module'

// The in-process Electron fixtures act as the MCP client of a real foreground tab.
// Expose its normal tag to the test in this process only, without a production IPC.
export async function loadReviewerTestHost() {
  const entry = new URL('../dist/src/main/main.js', import.meta.url).href
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context)
      if (url !== entry) return result
      // Under its own name: main.js may export meetingTabTag itself, and a second export of one name does not parse.
      return { ...result, source: Buffer.from(result.source).toString() + '\nexport { meetingTabTag as testMeetingTabTag }\n' }
    },
  })
  try {
    const { testMeetingTabTag: meetingTabTag } = await import(entry)
    return (url, id) => {
      if (!id) throw new Error('Missing foreground test tab')
      return url + '?tab=' + meetingTabTag(id)
    }
  } finally { hook.deregister() }
}
