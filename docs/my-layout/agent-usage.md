# Agent Usage Customizations (`my-layout`)

Personal additions on top of upstream `packages/agent-usage/mods/agent-usage/` (read `docs/agents/usage.md` for upstream invariants).

## Deliberate Personal Behaviors

- **Compact 32 px sidebar widget:** `usage-side` in `layouts/herdr-powertools.json` is sized to `32px` (vs upstream `62px`), with `glance.js` / `main.js` tailored for the compact bar.
- **Extended usage collection & reduction:** Customizations in `collect.mjs`, `limits.js`, `pace.js`, and `reduce.js` for local provider usage tracking and display.

## Tests

```powershell
node --test packages/agent-usage/mods/agent-usage/*.test.mjs
```
