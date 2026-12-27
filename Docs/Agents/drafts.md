# Drafts

The connected chat shell holds one editable new chat and up to seven saved drafts. Each keeps its project ID, model selection, display label, message and optional attachment. Saving and switching apply the existing 20,000 UTF-16 unit and 1 MiB file limits. Switching at capacity reuses a slot. No draft content is written to disk or sent by switching.

The shell must remain scoped to the active connection ID. Use `start(projectID:)` to save edits before starting from Workspace. A false result leaves the current draft intact. The send dialog reviews an exact draft, including its local ID. Only a confirmed send or explicit discard clears that draft. Sending and uncertain delivery lock the shelf.

On Windows, the three changed Swift files passed tree-sitter syntax parsing. The synthetic v1 loopback passed against 0ae7075. Scripts/check.sh stopped in the pinned desktop attachment test at remote-control.test.js line 1156 with “An attachment changed on disk.” The other 80 tests passed. Swift and Xcode are unavailable on this host.

On iOS, check switching two drafts with different attachments and models, renaming, deleting, replacing the active draft at capacity, and returning from Workspace. Check that a lost send receipt locks switching across tab changes, that creating a chat leaves saved drafts intact, and that disconnecting clears the shelf.
