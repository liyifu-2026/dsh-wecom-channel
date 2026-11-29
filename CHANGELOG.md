# Changelog

All notable changes to this fork are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
semantic versioning; the `0.x` line tracks DeepSeek Harness `0.2.x`.

## [0.2.0] — 2026-11-29

Fork of [`deepseek-harness-wecom@0.1.5`](https://github.com/sliverp/DeepSeek-harness-wecom)
(upstream commit `e241355`, built against DSH `0.1.0-rc.7`), ported to the
DeepSeek Harness `0.2.x` session API.

### Fixed — fatal host crashes on every inbound WeCom message

Three upstream API assumptions broke on DSH `0.2.2-rc.5`. Each one threw inside
an unawaited listener promise, which DSH escalates to a fatal host error, so the
whole desktop app exited and restarted instead of the bot replying:

- `agent.session.events` was removed. Reads now use `session.snapshotEvents()`
  (and `session.seq` for the turn start offset) in `ConversationManager` and the
  approval prompt detail builder.
- `sessionPersistence.list()` now returns `{ header: { id } }` snapshots rather
  than `{ id }`, so resume detection compared against `"undefined"` and every
  conversation took the *create* path. Creating an id whose session artifact
  already existed raised `SessionAlreadyExistsError` in a floating host promise
  and killed the host. `initialize()` now reads `entry.header.id` and filters
  empty ids.
- `sessionPersistence.inspect()` no longer exists on the jsonl backend. Resumed
  sessions now use the channel's configured preset instead of a preset read back
  from the stored header, which removes the dependency on that reader entirely.

### Fixed — smaller API drifts

- `ctx.commands.execute(agent, line, submittedAttachments, signal)` gained a
  `submittedAttachments` argument.
- `CallId` was renamed to `ToolCallId` and moved to `@deepseek-ai/dsh-llm/brand`.
- `@deepseek-ai/dsh-agent-presets` was replaced by
  `@deepseek-ai/dsh-agent-preset-registry`; the `ctx.agentPresets` augmentation
  now comes from the new package.

### Added

- WebSocket `message` / `event.enter_chat` listeners attach a rejection handler,
  so a handler failure is logged and answered instead of terminating the host.
- `logChannelError()` appends uncaught channel failures to
  `~/.dsh/wecom-channel-errors.log`, giving crashes a durable trace.

### Changed

- Package renamed to `dsh-wecom-channel`, version restarted at `0.2.0` to match
  the DSH line it targets.
- Peer and dev dependencies moved to DSH `0.2.2-rc.5` / `@deepseek-ai/cordis`
  `~4.1.0`; `@wecom/aibot-node-sdk` to `^1.0.7`.
- `.npmrc` pins `registry=https://registry.npmjs.org/` because mirrors lag
  behind the `next` dist-tag that carries DSH `0.2.x` packages.
- Test suite updated to the new session, command, and persistence shapes; the
  symlink assertion is skipped where the platform denies symlink creation.
