# Why WSL worktree caches stay in place

In a disposable linked worktree, a build lost access to a dependency when its cache moved.
The move succeeded on the same Linux filesystem, with ordinary files owned by the user.
Restricting moves to that case would still interrupt builds. Desktop therefore keeps
[Inspect storage](git-panel.md#inspect-storage-and-recover-selected-worktree-caches) read-only in WSL.

## Repeat the app check

On Windows with the project dependencies installed and Linux Node, Git and Copilot CLI available
in Ubuntu, run `corepack pnpm wsl:worktree-check Ubuntu`. The check uses a disposable Linux home
and worktrees. The storage step runs the built Electron app and a separate Linux Node process
that compiles a JavaScript dependency to V8 cached data outside the checkout.

- During compilation the Git panel offered inspection on the linked checkout and showed a
  complete report for `node_modules` and a tagged `.cache`. It offered no selection or move.
  A direct recovery request was refused. Compilation continued with the same directory inode
  at the same path and the build exited successfully.
- With the app still open, the test harness repeated the build and renamed the disposable
  `node_modules` into a new folder beside the worktree. The next dependency read failed with
  `ENOENT`. Only the harness performed this move.

## Can a last check or confirmation prevent this?

Separate experiments used WSL 2, Ubuntu 26.04.1, kernel 6.18.58.1, GNU Make 4.4.1 and GCC 15.2.
On both ext4 and tmpfs, the Makefile built a program from two C files that included the same
header in a Git-ignored cache marked with `CACHEDIR.TAG`. Each run paused between compiler
invocations. The build ran either from the checkout root or from a separate directory
using absolute paths.

Ten scans per run checked the build processes' `/proc` entries for working directory, open
descriptors, executable, root and memory maps. Between steps, none pointed into the cache.
Scanning the whole checkout found the working directory for the first launch style and
nothing for the second. A control process inside the cache was visible through both its
working directory and an open file. After it closed the descriptor and left the directory,
only the memory map still revealed the mapped file. Visibility also varies by process.
In one snapshot, the ordinary user was denied access to 44 of 54 descriptor directories
and 44 of 54 memory maps. Those processes' activity was unknown.

**Between reads.** With the build running outside the checkout, renaming the cache during
the pause interrupted the next compile on both filesystems. No cache file was open at the
move. Both controls that left the cache in place passed.

**With an open writer.** In a separate set of runs, the build opened an existing cache log
for append after the scan. The path, size and directory inode were unchanged. A fresh scan
could now see the descriptor. Neither the earlier scan nor a person confirming the displayed
path and size could reserve the folder.

| Operation before resuming the build | Result across both launch styles and filesystems |
| --- | --- |
| Leave the cache in place | All four builds compiled, linked and ran successfully. |
| Rename the cache into a sibling recovery directory | All four renames succeeded. Writes through the open descriptor changed the log in recovery. The build recreated the old directory, then GCC failed to find the header there. All four builds failed. |

The original header survived in recovery. The failure was a split cache and a disrupted build.

## What happens on failure?

These were separate Linux filesystem experiments using temporary folders. Desktop has no
WSL cache move or copy fallback.

| Test | Observed result |
| --- | --- |
| Rename from ext4 to tmpfs or a mounted Windows drive (`/mnt/d`) | `EXDEV`. The source inode and contents were unchanged and no destination appeared. |
| Rename into an unwritable recovery folder or move a mode `0555` cache to a different parent | `EACCES`. The source stayed in place. In a three-folder batch stopped on the second error, the first was already in recovery and the other two stayed in the checkout. |
| GNU `mv` 9.7 across filesystems into a private 1 MiB tmpfs | Four 700 KiB files exceeded the limit. On `ENOSPC` the four source inodes and hashes matched the originals. The destination contained one complete file, one partial file and two empty files. |
| Move a writable cache containing a mode `0555` directory or a different user's mode `0600` file | Both moves succeeded. The mover could not create a file in the nested directory or read the other user's file. The latter retained its owner and inode and could be moved back with the cache. |
| Symbolic links | A relative link within the cache and an absolute link to an outside file still worked. A relative link to a sibling outside the cache and an absolute link to the old cache path broke. |
| Hard links | Internal links still shared an inode. Writing through an outside link changed the file in recovery. |

These results cover the cases above on one distribution. They do not establish source
preservation after a crash or every copy failure. Windows clients accessing Linux files,
containers and other distributions were outside this test.
