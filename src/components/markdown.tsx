"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** Renders the assistant's Markdown. Raw HTML is not rendered (react-markdown escapes it), links open in a new tab. */
export function Markdown({ children }: { children: string }) {
  return (
    <div dir="auto" className="space-y-2 text-sm leading-relaxed text-ink-900 [&_a]:text-red-700 [&_a]:underline [&_code]:rounded [&_code]:bg-ink-100 [&_code]:px-1 [&_h2]:mt-3 [&_h2]:font-semibold [&_h3]:mt-2 [&_h3]:font-semibold [&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:ps-5 [&_strong]:font-semibold [&_table]:w-full [&_table]:text-xs [&_td]:border-t [&_td]:border-ink-100 [&_td]:px-2 [&_td]:py-1 [&_th]:px-2 [&_th]:py-1 [&_th]:text-start [&_th]:font-medium [&_ul]:list-disc [&_ul]:ps-5">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{
        a: ({ href, children: c }) => <a href={href} target="_blank" rel="noreferrer nofollow">{c}</a>,
        table: ({ children: c }) => <div className="overflow-x-auto"><table>{c}</table></div>,
      }}>{children}</ReactMarkdown>
    </div>
  );
}
