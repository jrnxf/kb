# kb

- Never write to the real store `~/.kb`. Test only with a throwaway `KB_HOME`.
- A change to hook or load wording needs the matching edit under `site/` in the same pull request.
- A skill that names a kb command in backticks lists that command in its `allowed-tools`.
- Commit subjects and pull request titles are one plain sentence, with no conventional-commit prefix.
- When a change alters how kb behaves, update the lifecycle doc `.lavish/kb-lifecycle.html` (gitignored) in the same change, then republish it where it is shared.

## Checks

Run these before you open a pull request. CI runs the same steps.

1. `bun install --cwd web --frozen-lockfile`
2. `bun run test` (it sets a 20 s time limit per test)
3. `bun run test:mod` (needs the Claude Code CLI on the path, no login)
4. `bun run typecheck`
5. `bun run build`, then commit any change under `web/dist`. CI fails when the committed `web/dist` differs from its sources.
