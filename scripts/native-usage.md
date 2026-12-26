# Native usage and old Convoke conversations

Enable **Settings → Personalization → Provider sessions → Log native usage for worker and coordination calls**. New worker calls, direct worker follow-ups and lead coordination calls in any conversation use the current setting. Old chats do not need to be re-created. The setting defaults off. It stores the provider transcript, including prompt and response content, in the local provider history. Disabling logging leaves prior history in place.

Convoke labels each auxiliary session with the call type, agent label and a short call ID. Codex may show a running worker in the chat list. Convoke asks Codex to archive the worker thread when the turn ends, including failed turns. If archiving is unavailable the thread can remain visible. Claude Code keeps the named sessions in its history. This does not change linked chats or clean up older sessions.

Tokscale 4.26.1 reads Claude Code from `~/.claude/projects` and Codex from both `~/.codex/sessions` and `~/.codex/archived_sessions` by default. If you scan only specific directories, include both Codex directories once. Use the existing provider roots when overriding CLAUDE_CONFIG_DIR or CODEX_HOME. Keep the Convoke display archives under `convoke/sessions` out of the scanner. When native persistence is confirmed, Convoke retains the Claude session ID or Codex thread and turn IDs on the call. A coordination call never replaces the lead chat. Provider discovery, planning and usage probes are unaffected.

Claude archives keep the requested alias in the start record. The finish record also includes `resolvedModel` when Claude Code reported one unambiguous version during initialization. For older calls the audit reads the original connection status. Use the version from that call when reconciling a ledger. Aliases such as `opus` can refer to different models on different days.

## Historical reconciliation

Run `node scripts/audit-native-usage.cjs > audit.json` outside any Tokscale scan root. This reads the configured local provider archives, one file at a time, without modifying them. It outputs counts, timestamps, provider, requested model, original call ID and a file digest. It omits conversation text. Keep this report private. It lists possible legacy calls and cannot establish whether they were credited.

A backfill requires independent evidence of both ephemeral operation and non-credit across all relevant sources, including manual imports. A day-level total, lack of a transcript, or a missing ID is insufficient. No historical usage is uploaded automatically.

If an independent reconciliation supplies that evidence, use `node scripts/audit-native-usage.cjs ledger.json review.json`. The ledger is a local input format for this script. Tokscale's aggregate submission response alone cannot produce it. Supply a JSON object with `format` set to `Convoke reconciliation v1` and a `records` array. For each record use the following fields.

- `provider`, `callId`, `archiveSha256`, `totalTokens` must match the original archive exactly.
- `persistence` must be `ephemeral` and `persistenceReference` must identify the supporting record.
- `disposition` must be `never-counted` and `exclusionReference` must identify independent accounting evidence. The operator must verify these sources. The script checks the references and matches the data but cannot authenticate an external ledger.
- `resolvedModel` must be the actual model at call time. `day` must be its original reporting date in YYYY-MM-DD format.

The script excludes duplicate or conflicting evidence, newer calls, native receipts, incomplete records and estimates. It refuses to overwrite an existing output file. It writes a Clawdboard-compatible aggregate with known costs only. Review with `tokscale import review.json --format clawdboard --offline --dry-run`. Unknown costs may appear as zero. No native logs are generated and the script never submits data. Record any separately imported calls as credited in the ledger before another reconciliation.
