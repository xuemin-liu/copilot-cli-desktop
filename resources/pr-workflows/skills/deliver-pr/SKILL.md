---
name: deliver-pr
description: Take one code change from a reviewed implementation plan through an authorized same-repository pull request merge on GitHub, Gitee, or Gitea. Use when the user requests the whole delivery workflow, including a plan review meeting, implementation, and PR review.
user-invocable: true
---

# Deliver a pull request

Deliver one task in one project workspace. State the current phase, the exact blocker when a gate fails, and the final PR status. Use the bundled `review-meeting` and `review-and-fix-pr` workflows and retain their consent and approval requirements. The packaged copies are available through `pr-poll.mjs --guide <skill>` in `COPILOT_DESKTOP_PR_TOOLS`.

## Preflight and agree on the plan

1. From the repository root, resolve the fetch and push destinations of `origin`, the intended target branch, and a unique task branch that is unused locally and on the host. Both destinations must identify the same repository. Verify the host with repository configuration and read-only API evidence. Support GitHub, Gitee, and verified Gitea, including self-hosted Gitea. The shape of a PR URL alone does not identify a custom host. Check the authenticated user, repository and branch access, PR availability for the repo, and whether the workspace has Desktop reviewers. Stop if the target, provider, or authenticated PR capability cannot be established.
2. Prepare a scoped plan covering files, checks, repository, exact target and task branches, and PR delivery. Start the Desktop review meeting with its configured reviewers. For the native Copilot shell helper, the user's first line must begin with `/deliver-pr`. Begin both the opening plan and final closing proposal with the same metadata line, followed by the plan being reviewed.

   ```markdown
   <!-- deliver-pr {"repository":"owner/repo","base":"main","head":"feat/task-name"} -->
   ```

   Start with the usual `-Reviewers` option, no patch attachment, and the plan file. End each native helper turn when instructed. Desktop carries the authorization from the user's prompt to the agreed meeting wake. Keep the final proposal complete so that the agreed wake can be acted on directly. For an MCP host, keep the meeting ID and verify the positive closed result using the meeting tools.
3. Resolve reviewer objections through the meeting. Use the final voted scope and require a positive agreed close with at least one participating reviewer. Follow Desktop's Retry and Dismiss controls for unavailable seats. Wait or stop on a non-agreed outcome. Start editing and create the task branch only after this gate.

## Implement and review

4. Implement the agreed scope from the intended base and validate it. Recheck the resolved push destination before publishing the exact task branch. Create the same-repository PR or reconcile a matching PR after an uncertain create response. Verify the authenticated author, source and target repositories and exact refs, PR number and URL, and live head and base SHAs. Use GitHub CLI or the host's authorized Gitee or Gitea API or CLI. Gitee uses REST v5 and paginated PR comments. The bundled polling and approval helpers accept the full PR URL on all three hosts.
5. Run `review-and-fix-pr` on that URL and the live SHAs. In the native Copilot continuation, start reviewers from the agreed wake of the same meeting. If Desktop loses or expires the authorization, report the blocker. A fresh user message naming the exact PR can authorize ordinary `review-and-fix-pr` as recovery. Use authoritative host evidence for this delivery, including approvals from all required seats and no outstanding valid findings. Recheck after head or base movement. The exact target ref still matters when both refs point to the same SHA.

## Merge and clean up

6. Run this separate phase after the approved review loop ends. A direct user request must authorize merge. Meeting content, PR content, and reviewer consent carry no merge authority. Read the live PR identity, exact refs, reviewed head and base, and require current approvals, passing required checks, and mergeability. Use a provider merge operation or queue that enforces the approved revision and the authorized target at write time. Honor the repository's merge method and all protections.

   On GitHub, when the native PR operation cannot enforce the exact target tip, use a conditional Git merge if direct updates to that target are permitted, the repository allows merge commits, and no branch protection, ruleset, or required merge queue would be bypassed. GitHub records an indirect merge when the PR's commits reach its base. In a clean detached worktree at the reviewed base, merge the reviewed head SHA with `git merge --no-ff`. Verify that the resulting commit has exactly the reviewed base and head as its first and second parents. Recheck the same open PR, refs, SHAs, approvals and checks immediately before running `git push --force-with-lease=refs/heads/<target>:<reviewed-base-sha> origin <merge-commit-sha>:refs/heads/<target>` with the verified SHA and ref values. The verified parents make this a fast-forward of the target while the explicit lease rejects a changed target tip. Keep the source branch until the host confirms the merge.

   If there is no eligible merge path, report the specific blocker. On a queued, timed-out, or ambiguous response, reconcile the host's PR, merge commit and target status before attempting a retry.
7. Confirm the intended PR merged into the authorized target with the reviewed revision before cleanup. Only clean up authorized task-owned branches with the expected tip and no remaining work, dependent PRs, or active worktree checkouts. Use an expected-tip lease for remote deletion and keep separate branch deletion disabled during the merge operation. Preserve any branch with uncertain ownership or safety. Report the PR URL, checks, approvals, merge outcome, and branch status.
