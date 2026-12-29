import { reviewArgs, type ReviewCommand } from '../wsl-review-command.js'

/** Synthetic Linux Copilot process for checkout and meeting tests. Like the CLI,
 * an explicit prompt replaces piped input. The reply must use the received receipt. */
export function copilotFixture(body: string): ReviewCommand {
  const code = String.raw`
    const args = process.argv.slice(1)
    if (args[args.indexOf('--output-format') + 1] !== 'json') process.exit(1)
    const input = args.includes('--prompt') ? args[args.indexOf('--prompt') + 1] : require('fs').readFileSync(0, 'utf8')
    // Live Copilot reviewers copy the whole final line, including the label.
    const receiptLine = input.split('\n').at(-1)
    if (!/^Receipt: END-[\da-f-]{36}$/.test(receiptLine)) process.exit(1)
    const receipt = receiptLine.slice('Receipt: '.length)
    const reply = (() => { ${body} })()
    console.log(JSON.stringify({ type: 'user.message', data: { content: input, transformedContent: input } }))
    console.log(JSON.stringify({ type: 'assistant.message', data: { content: 'Checking files', toolRequests: [{ name: 'view' }] } }))
    console.log(JSON.stringify({ type: 'assistant.message', data: { content: reply + '\n' + receiptLine, toolRequests: [] } }))
    console.log(JSON.stringify({ type: 'result', exitCode: 0 }))
  `
  return { cli: 'copilot', program: process.execPath, env: process.env,
    args: ['-e', code, '--', ...reviewArgs({ cli: 'copilot', id: 'test' })] }
}
