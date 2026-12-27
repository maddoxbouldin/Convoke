# Phone repository review

Open Repository from an authorized chat. The paired computer supplies the workspace. This needs a compatible desktop with the workbench explicitly enabled and a live interactive HTTPS session.

- Changes separates staged and working files, opens unified patches and confirms each stage, unstage, commit and push. The desktop rechecks the branch, index and reviewed patch. Nothing retries automatically.
- Files browses tracked and unignored repository files under the shared folder. Text previews are limited to 192 KB. The desktop rejects links, junctions, device paths, traversal and common secret filenames. Only enable the workbench for trusted users and repositories. Source files can contain sensitive content.
- Branches creates or switches local branches and fast-forwards the current branch from a local branch. Changing the checked-out branch requires a clean workspace. There is no force push, reset, branch deletion or automatic conflict resolution.
- Pulls uses the desktop’s signed-in GitHub CLI or GH_TOKEN/GITHUB_TOKEN. It lists the latest 30 open pull requests. File pages include change counts and patch excerpts. Check the complete change on GitHub if any patch is unavailable. Local checkmarks are temporary. Request changes, approve and merge each require confirmation and a matching PR head and target. GitHub permissions and required checks still apply. See [review operations](https://docs.github.com/en/rest/pulls/reviews) and [merge operations](https://docs.github.com/en/rest/pulls/pulls).
- Local changes require an attached branch and workspace at the repository root. When changes are hidden or truncated, the desktop refuses edits. GitHub push requires a supported origin and noninteractive Git credentials. The remote operations follow the desktop workbench policy of disabling local hooks. Repositories that rely on local hooks should use a regular desktop Git client.

The desktop service accepts structured actions through the authenticated workbench route. It never accepts a command, working directory or GitHub endpoint from a phone. The bridge and route are integrated separately. Revoke access before changing the scope of the shared repository. An already completed write cannot be undone by revocation.

## Checks

All five Node tests in src/phone-git.test.js passed on Windows using isolated temporary repositories, mocked GitHub responses and a revocation during the PR read. Swift 6 parsed all four iOS files. A separate Windows Swift check type-checked the request, reply and observable model with a stand-in bridge matching the actual method signature. Xcode, simulator layout checks, real remote pushes and GitHub writes were not run. No user repository or credentials were used for the tests.

## Incoming changes

Fetch branch updates the remote-tracking reference for just the current branch. Compare with origin reviews the fetched changes before a separately confirmed fast-forward to the exact reviewed commit. The sixth isolated desktop test passed for local tracking updates, stale approvals and fast-forwarding. No live fetch was run.
