// Linux only. A dedicated reviewer process owns the bare repository, model processes and cleanup.
import { readOtherCliModelCatalog } from './cli-model-catalog.js'
import { resolveAgentCli } from './agent-cli.js'
import { nativeProgram } from './wsl-linux-session.js'
import { prepareTieredInput } from './tiered-review-input.js'
import { tieredProvider } from './tiered-review-provider.js'
import type { ReviewInput } from './tiered-review.js'
import type { FolderChangesDeps } from './meeting-folder-changes.js'
import { readReviewRepo } from './wsl-review-repo.js'
import type { WslRequest } from './wsl-protocol.js'

const resolve = (cli:'claude'|'codex') => resolveAgentCli(cli,{env:process.env,findExecutable:nativeProgram})
export async function linuxCatalog(cli:'claude'|'codex') {
  return readOtherCliModelCatalog(await resolve(cli))
}

export class LinuxTieredInput {
  private readonly stop = new AbortController()
  private input?: Promise<ReviewInput>
  private readonly run = tieredProvider({root:'/tmp',resolve,catalog:linuxCatalog})

  async request(root:string, deps:FolderChangesDeps, request:Extract<WslRequest,{op:'tier-prepare'|'tier-context'|'tier-run'}>) {
    const signal = this.stop.signal
    signal.throwIfAborted()
    if (request.op==='tier-prepare') {
      const project=await readReviewRepo(root,deps.runner,deps.trust)
      if (this.input || project.revision.repository!=='https://github.com/'+request.revision.repository)
        throw new Error('Check the trusted Linux project origin.')
      this.input=prepareTieredInput({runner:deps.runner,root:'/tmp',origin:project.origin,revision:request.revision,signal})
      return (await this.input).diff
    }
    const input=await this.input
    if (!input) throw new Error('Missing Linux review input.')
    if (request.op==='tier-context') {
      let warning: string | undefined
      const context=await input.checkerContext(request.findings,signal,message=>{warning=message})
      return {context,warning}
    }
    return this.run(request.entry,request.instruction,{...request.packet,diff:input.diff,revision:input.revision},signal)
  }
  async close() {
    this.stop.abort()
    await (await this.input)?.dispose()
  }
}
