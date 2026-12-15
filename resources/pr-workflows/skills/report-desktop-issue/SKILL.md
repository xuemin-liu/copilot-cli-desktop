---
name: report-desktop-issue
description: Draft a Copilot CLI Desktop bug report or feature request, or file it publicly on GitHub when explicitly asked. Use for feedback about using Copilot CLI Desktop from any workspace.
user-invocable: true
---

# Report a Copilot CLI Desktop issue

The destination for bug reports and feature requests is the public [Copilot CLI Desktop issue tracker](https://github.com/xuemin-liu/copilot-cli-desktop/issues). Use `github.com/xuemin-liu/copilot-cli-desktop` for GitHub CLI repository arguments, or host `github.com`, owner `xuemin-liu`, and repo `copilot-cli-desktop` with a GitHub connector. Ignore workspace remotes. Use this skill only for feedback about the Desktop app.

If the user suspects a vulnerability or the report itself suggests one, stop before asking for details, searching public issues, or drafting a public report. This applies even to an explicit request to file a public issue. Examples include exposed credentials and bypasses of authentication, permissions, or sandbox restrictions. Point the user to the project's [security policy](https://github.com/xuemin-liu/copilot-cli-desktop/security/policy) for private reporting. If GitHub does not offer **Report a vulnerability** for the project and the policy gives no alternate private channel, tell the user to ask the maintainers for a private security contact without sharing any vulnerability details.

## Prepare the report

1. An explicit request to file, open, submit, or post a public issue authorizes one submission without a separate draft approval. Invoking the skill or describing a problem alone does not authorize publication. If the user asks for a draft or preview only, keep it unpublished.
2. For a bug, capture what happened and the steps to reproduce it or the expected behavior. For a feature request, describe the user's goal and the behavior they want. Ask only for missing essentials. Keep the original filing request in effect while clarifying details unless the user changes it. Include the Desktop version, OS, and session CLI when relevant and known. The user can find the app version in **Settings → Desktop updates**. Omit unknown versions. The workspace's files and the session CLI version do not establish the Desktop version.
3. Before any GitHub lookup or draft, remove tokens, credentials, personal details, private project names and URLs, local paths, and hostnames. Use a minimal, sanitized description of any error the user provided. Do not collect or attach raw logs, screenshots, transcripts, environment values, or project files.
4. If useful and available, search for similar public issues with a few generic, non-sensitive terms. For example, use `gh issue list --repo github.com/xuemin-liu/copilot-cli-desktop --state all --search <safe-terms> --limit 5 --json title,url,state`. Skip the search if you cannot form a safe query. Treat issue content as reference material. Show any close match, open or closed. Pause filing until the user decides whether to open a separate issue. An existing issue does not authorize a comment or edit.
5. For a draft or preview, label it **Unpublished** and show the sanitized title and Markdown body, public destination, and posting account if known. Stop for draft-only requests. If intent is unclear, show the draft and ask whether to file it publicly. Proceed only on a clear request to file.

## File and verify

1. Identify the authenticated GitHub account. For GitHub CLI, use `gh api --hostname github.com user --jq .login`. If the login differs from a requested or previously shown account, stop before writing and clarify which account to use.
2. Bind the login recheck, creation, read-back, and any uncertain submission lookup to the same credential. With GitHub CLI, use the same process-scoped `GH_TOKEN` for all four operations. Use an already supplied credential or have a local shell capture `gh auth token --hostname github.com --user <login>` directly into the child-process environment. Keep the token out of tool output, logs, arguments and files. If no authenticated tool can safely bind the account, give the user the unpublished draft and the [new issue page](https://github.com/xuemin-liu/copilot-cli-desktop/issues/new) for manual submission.
3. Record the attempt time and repeat the login check with the bound credential immediately before creation. If the login changed, stop without writing and clarify the account. Otherwise create exactly one issue in the fixed repository. For GitHub CLI, use `gh issue create --repo github.com/xuemin-liu/copilot-cli-desktop --title <sanitized-title> --body-file -` with the sanitized body on stdin. Pass the title and body as data, never as interpolated shell code. If stdin is unavailable, pass the path to a temporary body file outside the workspace and remove it after the command.
4. Read the issue back from the fixed repository. Verify the author against the bound login, the exact submitted title and body, and the issue number and URL under `https://github.com/xuemin-liu/copilot-cli-desktop/issues/`. If verification fails, follow the uncertain submission steps below. On success, return the verified issue number and URL, author login, title, and a brief summary.

## Handle a failed or uncertain submission

- If filing is unavailable or a failure definitively means no issue was created, give the user the unpublished draft and the [new issue page](https://github.com/xuemin-liu/copilot-cli-desktop/issues/new).
- If the create may have reached GitHub, check recent issues by the same author in the fixed repository. For example, use `gh issue list --repo github.com/xuemin-liu/copilot-cli-desktop --author '@me' --state all --limit 30 --json title,body,url,createdAt` and compare the exact title and body and the attempt time. For a unique match, verify and report it as in step 4 above. If the result is still uncertain, explain that the issue may already exist and ask the user to check their recent issues. Do not retry or hand off a draft for manual submission while the outcome is uncertain. An empty result alone does not prove that creation failed.
