# Security

How the dashboard meets the project's security requirements, and what to check before and after go-live.

| Requirement | How it is met |
|---|---|
| API keys stay server-side | All keys (Supabase service role, Google, Moz, Serper, PageSpeed, Anthropic, Resend, GitHub App, IndexNow, cron secret) are server environment variables. Only `NEXT_PUBLIC_SUPABASE_URL` and the anon key reach the browser, by design. The browser never calls Supabase or any API directly (`connect-src 'self'`). Settings shows only whether each key is set. |
| Service role key never exposed | Used only by `src/lib/supabase/admin.ts` (marked `server-only`) and the runner. Pages and server actions use the signed-in user's session, so Row Level Security applies. |
| Authenticated access | Supabase Auth, sign-ups disabled; `src/proxy.ts` redirects every page to `/login` and answers `401` on `/api/*` without a session. Roles: viewer, editor, admin (`profiles.role`, changed only by an admin through `set_user_role`). |
| Admin endpoints protected | `/api/cron/run` needs `Authorization: Bearer CRON_SECRET` (constant-time compare, ≥ 32 characters). Every server action checks the role first, and RLS checks it again in the database. |
| AI actions and approvals logged | Every assistant question, recommendation, draft, change request step, job run and AI cost is recorded (`activity_logs`, append-only; `approval_events`, append-only; `ai_messages`; `api_usage`). |
| No automatic publishing | The AI tools are read-only plus draft-only (recommendations, draft change requests). Nothing is published by the dashboard unless an admin turns on fully automatic mode (below). |
| Explicit approval before the live site changes | A change request must be approved by an admin (another admin if they wrote it); the database trigger enforces every step. Approval only opens a pull request on `top-tier` (one file, never `main`, never merged by the dashboard); a person merges it on GitHub. **Exception, chosen by the owner:** Settings → Automation → *Fully automatic* (admin only, off by default) lets the nightly `auto_optimize` job approve the title/description and internal-link changes *it* wrote, and the `change_requests` job merge their pull requests once every check on the website passed. The database allows the automation to approve only its own changes and only in that mode; it can never approve a person's change. Every automatic step is in `approval_events` and the Activity log as "Automation". |
| Backlink tracking untouched | This is a separate app and database; it does not read or write `top-tier-backlink-manager`. |

## Other protections

* **Prompt injection:** website text, search results and AI answers are treated as data. The assistant has no tool that changes anything outside the dashboard, and its drafts go through human review. The Content-Security-Policy blocks remote images, so injected Markdown cannot leak data through an image URL.
* **Spend limits:** a monthly AI budget (Settings) is checked before every Claude call; Moz rows have a monthly cap; web searches are counted in the AI cost.
* **Headers:** HSTS, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff`, a strict Referrer-Policy and Permissions-Policy, `X-Robots-Tag: noindex` on every response.
* **Outbound fetches:** the crawler and checks fetch only the website's own host (sitemaps, pages, robots.txt, llms.txt, key file), with timeouts and size limits.
* **GitHub:** the App token is requested per run, limited to `top-tier` with contents + pull requests write.
* **Dependencies:** `npm audit --omit=dev` reports no known vulnerabilities (checked at phase 7).

## Before go-live (checklist)

1. Supabase: run every migration in `supabase/migrations/` in order; Authentication → Providers → Email: **disable sign-ups**; add MFA for admins if available on your plan.
2. Create users in Supabase Auth, then set roles in Settings → Users (at least two admins, so approvals have a second person).
3. Hostinger: set the environment variables from `.env.example`; make sure no secret starts with `NEXT_PUBLIC_`.
4. Rotate any key that was ever pasted into chat, email or a ticket.
5. GitHub: create the App as in `docs/GITHUB.md`, installed on `top-tier` only; protect `main` and require the CI check.
6. Set the monthly AI budget and the Moz row limit in Settings.
7. Check the response headers (`curl -I https://seo.toptiertechservices.com/login`) include the Content-Security-Policy and `X-Robots-Tag: noindex`.
8. Do not add the dashboard to the website's sitemap or Search Console.
