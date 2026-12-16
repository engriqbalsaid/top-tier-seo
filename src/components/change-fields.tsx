// The page-change form fields (approval center, new and edit): title and description, and the optional H1, intro,
// extra sections and FAQs, each in English and Arabic. On an English-only website (`englishOnly`): the English title and
// description only. Server component; plain form fields only.
import { Input, Label } from "@/components/ui";
import type { ChangeFormValues } from "@/lib/changes/form";
import {
  ANSWER_MAX, DESC_MAX, FAQS_MAX, H1_MAX, HEADING_MAX, INTRO_MAX_PARAGRAPHS, PARAGRAPH_MAX, PARAGRAPH_MIN, QUESTION_MAX, SECTIONS_MAX, TITLE_MAX, TITLE_SHOWN_MAX,
} from "@/lib/changes/meta";

const textareaClass = "w-full rounded-lg border border-ink-200 px-3 py-2 text-sm focus:border-red-600 focus:outline-none focus:ring-2 focus:ring-red-100";
const LANGS = [["en", "English"], ["ar", "Arabic · العربية"]] as const;
/** Labels inside the optional parts; isolated so they read left to right on the Arabic side too. */
const PART_LANGS = [["en", "English"], ["ar", "Arabic"]] as const;

/** One optional part: a tick box, then the English and Arabic fields side by side. */
function Part({ name, checked, title, hint, children }: { name: string; checked: boolean; title: string; hint: string; children: React.ReactNode }) {
  return (
    <fieldset className="space-y-3 rounded-lg border border-ink-100 p-4">
      <legend className="sr-only">{title}</legend>
      <label className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <input type="checkbox" name={name} defaultChecked={checked} className="size-4 translate-y-0.5 accent-red-600" />
        <span className="text-sm font-medium text-ink-900">{title}</span>
        <span className="text-xs text-ink-500">{hint}</span>
      </label>
      <div className="grid gap-4 lg:grid-cols-2">{children}</div>
    </fieldset>
  );
}

function Side({ k, children }: { k: "en" | "ar"; children: React.ReactNode }) {
  return <div className="min-w-0 space-y-2" dir={k === "ar" ? "rtl" : "ltr"} lang={k}>{children}</div>;
}

/**
 * `brandSuffix`: what the website adds to a title that does not name the brand ("" = titles are used as written).
 * `englishOnly`: one English page, title and description only (the website takes nothing else from the dashboard).
 */
export function ChangeFields({ v, idPrefix = "", brandSuffix = " | Top Tier", englishOnly = false }:
  { v: ChangeFormValues; idPrefix?: string; brandSuffix?: string; englishOnly?: boolean }) {
  const id = (s: string) => `${idPrefix}${s}`;
  const titleHint = brandSuffix
    ? <>({TITLE_MAX} max, best {TITLE_SHOWN_MAX - brandSuffix.length} or fewer: the site adds &quot;{brandSuffix}&quot;)</>
    : <>({TITLE_MAX} max, best {TITLE_SHOWN_MAX} or fewer: used exactly as written)</>;
  return (
    <div className="space-y-5">
      <p className="text-xs text-ink-500">
        {englishOnly
          ? "A title or description left empty keeps what the page shows now. This website takes title and description changes from the dashboard."
          : "Change one language or both. A title, description or H1 left empty keeps what that page shows now. Page copy written in one language only is translated into the other when you save; check it before submitting for approval."}
      </p>
      <div className={englishOnly ? "grid gap-5" : "grid gap-5 lg:grid-cols-2"}>
        {LANGS.filter(([k]) => !englishOnly || k === "en").map(([k, label]) => (
          <fieldset key={k} className="min-w-0 space-y-3" dir={k === "ar" ? "rtl" : "ltr"} lang={k}>
            <legend className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-500">{label}</legend>
            <div>
              <Label htmlFor={id(`${k}_title`)}>Title <span className="font-normal text-ink-500">{titleHint}</span></Label>
              <Input id={id(`${k}_title`)} name={`${k}_title`} defaultValue={v[k].title} maxLength={TITLE_MAX} />
            </div>
            <div>
              <Label htmlFor={id(`${k}_description`)}>Meta description <span className="font-normal text-ink-500">(50–{DESC_MAX})</span></Label>
              <textarea id={id(`${k}_description`)} name={`${k}_description`} defaultValue={v[k].description} maxLength={DESC_MAX} rows={3} className={textareaClass} />
            </div>
          </fieldset>
        ))}
      </div>

      {!englishOnly && <Part name="include_h1" checked={v.include.h1} title="Change the H1" hint="the page's main heading; leave a language empty to keep its H1">
        {PART_LANGS.map(([k, label]) => (
          <Side key={k} k={k}>
            <Label htmlFor={id(`${k}_h1`)}><bdi>{label} H1 <span className="font-normal text-ink-500">(10–{H1_MAX})</span></bdi></Label>
            <Input id={id(`${k}_h1`)} name={`${k}_h1`} defaultValue={v[k].h1} maxLength={H1_MAX} />
          </Side>
        ))}
      </Part>}

      {!englishOnly && v.bodyAllowed ? (
        <div className="space-y-4">
          <div>
            <p className="text-sm font-semibold text-ink-900">Page copy</p>
            <p className="text-xs text-ink-500">
              Tick the parts to publish; unticked parts stay as the page shows them now. A part written in one language only is
              translated into the other when you save. Separate paragraphs with a blank line
              ({PARAGRAPH_MIN}–{PARAGRAPH_MAX} characters each). Plain text only: every [placeholder] and &ldquo;…&rdquo; must be filled in before it can be saved.
            </p>
          </div>

          <Part name="include_intro" checked={v.include.intro} title="Intro" hint={`replaces the page's opening paragraph(s); 1–${INTRO_MAX_PARAGRAPHS} paragraphs`}>
            {PART_LANGS.map(([k, label]) => (
              <Side key={k} k={k}>
                <Label htmlFor={id(`${k}_intro`)}><bdi>{label}</bdi></Label>
                <textarea id={id(`${k}_intro`)} name={`${k}_intro`} defaultValue={v[k].intro} rows={6} className={textareaClass} />
              </Side>
            ))}
          </Part>

          {v.en.sections.map((_, i) => (
            <Part key={`s${i}`} name={`include_section_${i}`} checked={v.include.sections[i]} title={`New section ${i + 1}`}
              hint={`added after the page's own sections; up to ${SECTIONS_MAX} sections, 1–4 paragraphs each`}>
              {PART_LANGS.map(([k, label]) => {
                const s = v[k].sections[i];
                return (
                  <Side key={k} k={k}>
                    <Label htmlFor={id(`${k}_section_heading_${i}`)}><bdi>{label} heading <span className="font-normal text-ink-500">(5–{HEADING_MAX})</span></bdi></Label>
                    <Input id={id(`${k}_section_heading_${i}`)} name={`${k}_section_heading_${i}`} defaultValue={s.heading} maxLength={HEADING_MAX} />
                    <Label htmlFor={id(`${k}_section_body_${i}`)}><bdi>{label} text</bdi></Label>
                    <textarea id={id(`${k}_section_body_${i}`)} name={`${k}_section_body_${i}`} defaultValue={s.body} rows={7} className={textareaClass}
                      placeholder={s.brief ? `Not written yet. Brief: ${s.brief}` : undefined} />
                    {!s.body && s.brief && <p className="text-xs text-warning">No finished text yet: use &ldquo;Write final copy&rdquo; on the draft, or write it here.</p>}
                  </Side>
                );
              })}
            </Part>
          ))}

          {v.en.faqs.map((_, i) => (
            <Part key={`f${i}`} name={`include_faq_${i}`} checked={v.include.faqs[i]} title={`New FAQ ${i + 1}`}
              hint={`shown before the page's own FAQs and added to its FAQ schema; up to ${FAQS_MAX}`}>
              {PART_LANGS.map(([k, label]) => {
                const f = v[k].faqs[i];
                return (
                  <Side key={k} k={k}>
                    <Label htmlFor={id(`${k}_faq_question_${i}`)}><bdi>{label} question <span className="font-normal text-ink-500">(ends with ?)</span></bdi></Label>
                    <Input id={id(`${k}_faq_question_${i}`)} name={`${k}_faq_question_${i}`} defaultValue={f.question} maxLength={QUESTION_MAX} />
                    <Label htmlFor={id(`${k}_faq_answer_${i}`)}><bdi>{label} answer <span className="font-normal text-ink-500">(40–{ANSWER_MAX})</span></bdi></Label>
                    <textarea id={id(`${k}_faq_answer_${i}`)} name={`${k}_faq_answer_${i}`} defaultValue={f.answer} rows={3} className={textareaClass} />
                  </Side>
                );
              })}
            </Part>
          ))}
        </div>
      ) : englishOnly ? null : (
        <p className="text-xs text-ink-500">The intro, sections and FAQs can be changed on service and sub-service pages only; on this page the change covers the title, description and H1.</p>
      )}
    </div>
  );
}
