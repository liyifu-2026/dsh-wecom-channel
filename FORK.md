# Fork notes

`dsh-wecom-channel` is a maintained fork of
[`sliverp/DeepSeek-harness-wecom`](https://github.com/sliverp/DeepSeek-harness-wecom).

- Upstream base: commit `e241355f081c90cddfcc16d0e26020a5db30be25` (`0.1.5`,
  2026-08-19, authored against DSH `0.1.0-rc.7`).
- This fork: DSH `0.2.x` compatibility (see `CHANGELOG.md`) plus listener
  isolation and channel diagnostics. Feature set and configuration surface are
  otherwise unchanged, so the upstream README still describes behaviour
  accurately apart from package names.

## Tracking upstream

```sh
git remote add upstream https://github.com/sliverp/DeepSeek-harness-wecom.git
git fetch upstream
git log --oneline upstream/main ^main        # what is new upstream
git cherry-pick <sha>                         # or rebase the fork onto upstream/main
```

Do **not** merge upstream blindly: upstream `dist/` is built against the DSH
`0.1.x` session API and would reintroduce the fatal crashes documented in
`CHANGELOG.md`. Re-apply `src/` changes through `pnpm run check` (typecheck +
tests + build) before committing.

## Compatibility matrix

| Fork | DeepSeek Harness | cordis | `@wecom/aibot-node-sdk` |
| --- | --- | --- | --- |
| `0.2.x` | `>=0.2.2-rc.5` | `>=4.1.0` | `^1.0.7` |

DSH `0.2.x` packages are published on the npm `next` tag, and mirrors such as
`registry.npmmirror.com` lag behind them; `.npmrc` therefore pins the official
registry for local development.

## Verifying a build before installing

```sh
pnpm install
pnpm run check          # typecheck + 43 unit tests + tsup build
```

Then install the working copy into a profile:

```sh
pnpm dsh plugin --profile <name> add /absolute/path/to/dsh-wecom-channel
```

(or use the in-app plugin manager with `file:<path>` as the spec).
