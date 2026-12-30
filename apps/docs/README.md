# Enbox website & documentation

Public splash page (<https://enbox.id>) and developer documentation (<https://enbox.id/docs>) for Enbox. Built with **Fumadocs + Next.js**, deployed as a static export to **Cloudflare Pages** (`enbox-docs`).

Read this when:

- You're editing MDX under `apps/docs/content/docs/`.
- You're changing the Fumadocs theme, layout, or design tokens.
- The docs deploy fails and you need to reproduce the build locally.
- You're adding a new section and need to wire it into the sidebar.

The docs site is **excluded** from the monorepo-wide `bun run build`, `bun run lint`, and `bun run test:node` commands. It uses **Biome** (not ESLint) and **Next.js** (not esbuild) — so the root linter rules in [`../../AGENTS.md`](../../AGENTS.md) do not apply here.

## Build & dev

```bash
bun run docs:dev        # Dev server on localhost:3000
bun run docs:build      # Static export to apps/docs/out/
bun run --filter @enbox/docs start  # Preview the static export locally with Bun
```

The preview command serves the existing `out/` directory on port 4173. Pass
`--port <port>` to choose another port. Cloudflare Pages serves the deployed site.

## Content

- `content/docs/` — MDX files (guides + API reference).
- Sidebar ordering via `meta.json` files in each directory.
- Fumadocs MDX components available: `<Cards>`, `<Card>`, `<Callout>`, `<Steps>`, `<Tabs>`.

## Design system

The Fumadocs theme is overridden in `src/app/global.css` to map `--color-fd-*` CSS variables to Enbox design tokens. Dark mode is default. Fonts: Inter + JetBrains Mono.

## Deployment

CI workflow `.github/workflows/docs-deploy.yml` triggers on changes to `apps/docs/`, `docs/`, or `packages/*/src/**`. On push to `main`, it builds and deploys to Cloudflare Pages with `bun run --filter @enbox/docs deploy`, using the exact Wrangler version installed from `bun.lock`. Requires `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets.
