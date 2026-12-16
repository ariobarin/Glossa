# Maintainer guidance

## Purpose

Glossa lets people keep working through available ChatGPT subscription usage when Codex runs out. That extra source of usage is the reason to use it; connecting ChatGPT to the local project is how it works. Lead product introductions with that purpose. Use a direct, informal voice that addresses the reader. Keep first-person personal stories on the founder's website. Do not promise unlimited usage or Codex feature parity. Plan limits and model/tool availability still apply.

Technically, Glossa is a thin execution bridge between ChatGPT and an explicitly exposed local coding workspace. Keep the hosted relay small and keep filesystem and process authority on the local worker.

Read `docs/architecture.md` and `docs/security.md` before changing trust boundaries.

## Rules

- Do not add an LLM, agent loop, conversation store, planner, or model provider integration.
- Keep source code, builds, command execution, and developer credentials on the worker.
- Enforce path and process boundaries on the worker, not only on the relay.
- Never make home, drive, or filesystem roots the default exposure.
- Treat command execution as the full authority of the worker account.
- Keep one relay process and one Postgres database until routing state has an external coordination design.
- Do not persist file contents, command arguments, command output, tokens, or local absolute paths.
- Keep dependencies exact.
- Do not commit credentials, browser state, logs, generated runtime state, or local paths.
- Update documentation when behavior, trust, deployment, or ownership changes.

## Workflow

1. State the smallest useful behavior.
2. Identify whether the relay, worker, protocol, or deployment owns it.
3. Run `npm run check`.
4. Verify the real CLI or HTTP flow when integration behavior changes.
5. Open one focused pull request.

## Website builds

Edit Markdown sources, not generated HTML. `npm run docs:build` generates the eight documentation pages, and `npm run site:check` validates them. Only the handwritten `site/index.html` stays tracked. CI and the Cloudflare build regenerate documentation before validation or deployment.

The site is the Cloudflare Worker `glossa-site`, static files only, configured in `wrangler.jsonc`. Redirects and the `/install` rewrite live in `site/_redirects`, and response headers in `site/_headers`. To deploy by hand, run `npm run docs:build && npm run site:check && npx wrangler@4.175.0 deploy`. Cloudflare also hosts DNS for `glossa.sh`; keep the `mcp` record DNS only, because it points at the relay on Heroku.

## HUD visual changes

When changing the CLI HUD, run `npm run cli:hud-preview -- --screen <screen>` and inspect `.hud-preview/current.png` with Glossa's `view_image` tool before considering the UI done. Use `--width` and `--height` to exercise terminal sizes. The preview uses synthetic state and a real terminal parser, replaces the preview directory on every run, and prints the exact text frame to the command output. Use `npm run cli:hud-preview -- --clean` when the image is no longer needed. Do not capture a live HUD into the repository or ask the user to provide screenshots when the preview can reproduce the state.

## Account safety

When a service login is required, open the official page and let the user enter passwords and MFA. Never request, view, copy, or store those values.
