import { checkoutFailure, type CheckoutOperation } from './checkout-failure.js'
import { checkoutRunner, type CheckoutContext } from './checkout-git.js'
import { enclosingRepository } from './git-discovery.js'
import { ceilingDirectories } from './git-env.js'
import { scanRepoConfig, type GitTrustStore } from './git-trust.js'
import type { GitRunner } from './git-runner.js'
import { githubRemoteRepository, type GithubSnapshot } from './workflow-github.js'

/** Use the Git panel's filesystem/config trust checks before inspecting a checkout for unattended work. */
export async function verifyWorkflowCheckout(folder:string, snapshot:GithubSnapshot, runner:Pick<GitRunner, 'run'>,
  trust:Pick<GitTrustStore, 'isTrusted'|'areIncludesApproved'>, checkout?:CheckoutContext):Promise<void> {
  const git=checkout ? checkoutRunner(runner,checkout) : runner
  const repo=await enclosingRepository(folder)
  if(repo.kind!=='found'||repo.issue)throw new Error('Open a local Git checkout before enabling follow-ups')
  const scan=await scanRepoConfig(git,repo.root,checkout?.signal,trust)
  if(scan.items.length&&!await trust.isTrusted(repo.root,scan.hash))throw new Error('Review this repository’s settings in the Git panel first')
  const ceiling=ceilingDirectories(repo.root)
  const verify=async(operation:CheckoutOperation,args:readonly string[],matches:(value:string)=>boolean)=>{
    const result=await git.run({cwd:repo.root,disableHooks:true,args,kind:'read',timeoutMs:30_000,maxStdoutBytes:64_000,
      environment:ceiling?{extra:{GIT_CEILING_DIRECTORIES:ceiling}}:undefined})
    const failed=result.exitCode!==0||result.timedOut||result.cancelled||result.stdoutTruncated
    if(!failed&&matches(result.stdout.toString('utf8').trim()))return
    if(checkout)throw checkoutFailure(operation,'invalid',checkout.gitReadTimeoutSeconds*1000,result.durationMs)
    if(failed)throw new Error('Could not verify the current checkout')
    throw new Error('Follow-ups need the clean PR branch at its current head; reconcile local changes first')
  }
  await verify('origin',['remote','get-url','origin'],value=>githubRemoteRepository(value)===snapshot.headRepository.toLowerCase())
  await verify('branch',['symbolic-ref','--quiet','--short','HEAD'],value=>value===snapshot.branch)
  await verify('revision',['rev-parse','--verify','HEAD'],value=>value===snapshot.head)
  await verify('status',['status','--porcelain=v1','--untracked-files=normal'],value=>!value)
}
