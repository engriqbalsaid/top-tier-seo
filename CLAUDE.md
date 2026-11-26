@AGENTS.md

# Top Tier SEO: project rules

* Plan and phases: `docs/PLAN.md`. Deployment: `docs/HOSTINGER.md`.
* Production builds use webpack (`next build --webpack`) with `@tailwindcss/postcss`, like the website; Turbopack CSS crashed on Hostinger.
* Everything under `src/app/(app)` is rendered per request (`dynamic = "force-dynamic"` on the layout). Do not prerender signed-in pages.
* Secrets only in server env vars. Never in the database, code, logs or `NEXT_PUBLIC_*`. Integration status shows booleans only.
* Pages and server actions use the session client (`src/lib/supabase/server.ts`), so RLS applies. The service-role client is for server jobs only.
* Database changes are new, additive migrations in `supabase/migrations/`, with RLS in the same change and tests in `tests/db/`.
* Runner code (`src/lib/runner/`, `scripts/seo-runner.ts`) runs outside Next.js and must not import `server-only` modules.
  Rebuild the bundle with `npm run build:runner` and commit it.
* The dashboard never modifies the live website directly; approved changes become PRs on `engriqbalsaid/top-tier`,
  which must follow that repo's bilingual (EN + AR) rules.
* Server pages must not pass functions (render props, formatters, callbacks) to client components; Next.js rejects them
  at render time, which typecheck and build do not catch. Use named options (`valueFormat="decimal"`) and the
  `ActionForm` / `SubmitButton` / `FieldError` helpers. Render each changed page before committing.
* Run `npm test && npm run typecheck && npm run lint && npm run build` before committing.
