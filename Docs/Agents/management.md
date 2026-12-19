# Agents and workspace management

## Scope

Reviewed f9648bb and the pinned desktop contract. Using the shared DesktopManagement protocol on ui/agents-workspaces. Tech lead owns the Workspace tab. Chat controls owns the in-chat link, lead messages, questions, approvals and exact-run stop. Desktop handles worker creation, removal, configuration and stopping individual workers. No phone routes for these or for resuming a paused queue.

## Progress

- Contract review complete. Planned scoped creation with explicit desktop focus, worker transcripts and messaging, lead configuration, access mode and queue controls. Waiting on adapter and navigation integration. No tests run yet.
