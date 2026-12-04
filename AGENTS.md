# kb

- When a change alters how kb behaves, update the lifecycle doc `.lavish/kb-lifecycle.html` (gitignored) in the same change, then republish it where it is shared.

## Checks

Run these before you open a pull request. CI runs the same steps.

1. `bun install --cwd web --frozen-lockfile`
2. `bun run test` (it sets a 20 s time limit per test)
3. `bun run test:mod` (needs the Claude Code CLI on the path, no login)
4. `bun run typecheck`
5. `bun run build`, then commit any change under `web/dist`. CI fails when the committed `web/dist` differs from its sources.
