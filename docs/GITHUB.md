# GitHub App: approved changes become pull requests on `top-tier`

The dashboard never edits the live website. An admin approves a change in the **Approval center**; the dashboard then
opens a pull request on `engriqbalsaid/top-tier` that edits only `src/i18n/seo-overrides.json` (English and Arabic
together). A person reviews and merges it on GitHub; Hostinger deploys; the dashboard checks both live pages and marks
the change **verified** (or **failed** if it is not live 48 hours after the merge).

## 0. One-time website change

Merge the `top-tier` pull request **"SEO title/description overrides"** (branch `seo/metadata-overrides`). It adds the
empty overrides file, applies overrides in `buildMetadata()`, and makes `npm run i18n:check` fail if an override has no
Arabic (or English) counterpart. Also merge **"CI: i18n check, lint and production build"** (branch `ci/build-check`)
so every dashboard pull request is checked before anyone can merge it. Optionally, in `top-tier` → Settings → Branches,
protect `main` and require the CI check.

For page copy (intro, extra sections and FAQs on service and sub-service pages), also merge the `top-tier` pull request
**"SEO overrides: approved body copy (intro, sections, FAQs) on service pages"** (branch `feat/body-overrides`). Until it
is merged, a page-copy change still opens a pull request, but the website ignores the copy and the live check fails.

### Page copy

On a Content optimisation page, an AI draft suggests the intro, sections (as briefs) and FAQs. **Write final copy** turns
the section briefs into finished English and Arabic text from the page's own facts; anything it cannot know stays as a
visible `[placeholder]`. **Propose this change** opens the change form with every part pre-filled: tick the parts to
publish, edit them, and fill in every placeholder (saving is blocked while a ticked part has a `[placeholder]` or "…").
The website's rules are checked before saving and again before the pull request: plain text, English and Arabic
together with the same number of sections and FAQs, 1–3 intro paragraphs, up to 4 sections and 6 FAQs, and no
sentence copied from another page's approved copy. The nightly automation still changes only titles, descriptions
and H1s.

## 1. Create the App

GitHub → your profile → **Settings → Developer settings → GitHub Apps → New GitHub App**

* Name: `Top Tier SEO` · Homepage URL: `https://seo.toptiertechservices.com`
* Webhook: **untick Active** (the dashboard polls; no webhook needed)
* Repository permissions: **Contents: Read and write**, **Pull requests: Read and write**, **Checks: Read-only** (only needed for fully automatic mode), Metadata: Read-only. Nothing else.
* Where can this GitHub App be installed: **Only on this account**

Create it, note the **App ID**, then **Generate a private key** (a `.pem` file downloads).

## 2. Install it on the website repositories

App page → **Install App** → your account → **Only select repositories → top-tier** (and `rapid-plumbers-dubai`,
`ac-experts-dubai` for the other two websites, see `docs/SITES.md`) → Install.
The URL then ends in `/installations/<number>`: that number is the **installation ID**.

## 3. Environment variables (Hostinger web app, and the cron env file if you use one)

| Variable | Value |
|---|---|
| `GITHUB_APP_ID` | the App ID |
| `GITHUB_APP_INSTALLATION_ID` | the installation ID |
| `GITHUB_APP_PRIVATE_KEY_B64` | `base64 -w0 top-tier-seo.*.private-key.pem` (one line). Delete the `.pem` afterwards. |

Settings → Integrations should show **GitHub App: configured**.

## 4. Running it

Approving a change starts the `change_requests` job straight away (it opens the pull request within a minute).
Enable `change_requests` in Settings (or add the cron line in `docs/HOSTINGER.md`) so merged pull requests are noticed
and live pages are checked every 15 minutes. **Check pull requests now** in the Approval center runs it on demand.

Safety: the token the job uses is limited to the one website's repository with contents + pull requests; the code refuses to write to
`main` and edits only the files it needs. It merges only in fully automatic mode (below). Every step is in the change request's history and the Activity log.

## Internal links (also approval → pull request)

On **Internal linking**, tick up to 10 suggestions and click **Propose ticked links**. The change request goes through
the same approval steps. The pull request:

* wraps each anchor in the website's own link markup `[[anchor|/path]]` in the exact paragraph the suggestion came from
  (found by its surrounding text; if the first place is a summary box, later places on the same page are tried);
* never changes wording. For English pages the paragraph's Arabic translation is moved to its new key, so the Arabic page
  keeps its text; for Arabic pages the link goes into the Arabic translation;
* only edits text the website already shows with links (a field with at least two links in the same file), so markup
  can never appear as plain text; anything else is listed in the pull request as "add by hand".

Suggestions are checked against the website's code on `main` when the technical audit rebuilds them (with the GitHub App
set up): only links a pull request can really add are offered. Phrases in cards, menus, buttons or summary boxes, and
phrases that are already a link, are left out. If a change still cannot be placed (the website changed in between), it
fails with the reason for each link, and its suggestions go back to the list for the next audit to re-check. Without
the GitHub App the suggestions are not checked.

After the merge the job checks each source page shows the link, and fails the change if link markup is visible as text.
The technical audit also flags "Link markup visible as text" on any page.

## Fully automatic mode (Settings → Automation)

Off by default. In **Draft for approval** mode the nightly `auto_optimize` job writes new English + Arabic titles and
descriptions for up to N pages scoring below the threshold (title or description must be the reason), plus one bundle of
the best internal links, and leaves them in the Approval center. In **Fully automatic** mode it also approves them, and the
`change_requests` job merges each pull request once it is at least 10 minutes old, every check run on its latest commit
has passed, and GitHub reports no conflicts (it merges at that exact commit). A failed check, or no checks within 2 hours,
marks the change **failed** and leaves the pull request open for a person.

## Pull requests with conflicts are rebuilt, not resolved by hand

Every title/description change edits `src/i18n/seo-overrides.json`, so open pull requests conflict once another one is
merged. Resolving that in GitHub's editor has broken the file (a dropped `},`), which fails the website build. Instead,
`change_requests` **rebuilds** a conflicted pull request (any mode, anyone's change): it points the `seo/cr-…` branch at the
latest `main` and applies the same approved change again, so the pull request shows one clean commit and the website's
checks run again. It never merges here and never writes to `main`. It is done once per new `main` commit and logged as
`change_request.rebuilt`.

A branch is rebuilt only if all its commits are the App's, GitHub Actions' (the Arabic sync) or merges of `main`. If a
person committed anything else to it, nothing is discarded: the change request says so (and, in fully automatic mode, is
marked failed) so a person can resolve it or close the pull request and submit the change again. **Don't resolve these
conflicts by hand**: wait for the next 15-minute run.

To use it: add **Checks: Read-only** to the App (App settings → Permissions) and accept the new permission on the
installation (GitHub emails you, or Settings → Applications → Configure); add the `auto_optimize` cron line from
`docs/HOSTINGER.md`; keep `change_requests` running every 15 minutes. Only changes the automation wrote are ever
merged automatically; people's changes still need a person to merge.

**AI search questions first.** Each tracked question on **AI search visibility** has a page that should answer it
(matched from the question's words, or set by hand). The weekly check records whether that page is cited and flags
lost citations in the Activity log; the nightly automation works on those pages first and asks Claude to make the new
title and description answer the questions.

**H1 headings.** When a page's main search is missing from its H1, the automatic change also sets a new English and
Arabic H1. It goes into the same `seo-overrides.json` entry (`"h1"`), which the website applies with `seoH1()` (website
pull request "SEO overrides: optional H1 per page"; merge that one first). The live check then also compares the H1.
