# Native conversation review

Based on ios-release a14013e. All simulator examples use synthetic data.

- The lead and worker transcripts render the public ordered events, including commands, file activity, searches, checklists and tool status. Current desktop grants expose file names and exit codes where available. They omit raw shell text, stdout and private reasoning. A text-only history still renders Markdown.
- Unchanged history reuses the prior projection only for a validated transport cache hit in the same pairing. The composer has a larger focus target. Model choice uses a single provider list with inline reasoning and speed. Desktop capability checks still apply.
- Images in messages and questions use current signed HTTPS grants with two concurrent reads, a 32 MB per-file transport limit and a bounded in-memory original cache. The viewer supports zoom, Copy Image, system sharing, Save to Files and explicit add-only Photos saving. LAN and unsupported files retain their existing restrictions.
- The arrow floats over the transcript. Tables and code blocks take horizontal pans within their own bounds.

## Validation on Windows

- Scripts/check.sh against the pinned desktop passed 81 Node tests and the v1 loopback check. It stopped at xcrun, which is unavailable here. The current desktop remote-control suite separately passed 48 tests.
- Checked Git whitespace, shell syntax, the eight simulator test references and Swift syntax with a third-party parser, normalizing unsupported Swift Testing macros and await predicates for that parser only.
- Run Scripts/check.sh and Scripts/review-ios.sh on macOS for Swift type checking, package tests and simulator coverage. Confirm keyboard focus, model selection, wide tables, scrolling, image zoom, the share sheet and Photos permission outcomes on a phone. No native build or device verification was performed here.
