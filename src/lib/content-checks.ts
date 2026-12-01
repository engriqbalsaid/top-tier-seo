// Plain-language labels for the content checks computed by public.content_scores().
export const CONTENT_CHECKS: Record<string, { label: string; fix: string }> = {
  focus_not_in_title: { label: "Main query not in title", fix: "Some words of the main search query are missing from the title. Use them naturally, near the start (small words and \"Dubai\" do not count)." },
  thin_content: { label: "Too little content", fix: "Service and blog pages need 600+ useful words (area pages 400+): what is included, prices, process, local details, FAQs." },
  low_ctr: { label: "Low click-through rate", fix: "Ranks on page 1 but few people click: rewrite the title and description to be more compelling." },
  striking_queries_missing: { label: "Queries close to page 1 not covered", fix: "Add sections that answer the queries ranking 4–20 whose words are missing from the page." },
  focus_not_in_h1: { label: "Main query not in H1", fix: "Use the words of the main search query (naturally) in the H1." },
  few_internal_links: { label: "Fewer than 3 internal links point here", fix: "Link to this page from related services, areas and blog posts (see Internal linking)." },
  title_length: { label: "Title too short or too long", fix: "Aim for 30–60 characters." },
  meta_length: { label: "Description too short or too long", fix: "Aim for 120–160 characters with a call to action." },
  focus_not_in_meta: { label: "Main query not in description", fix: "Use the words of the main query in the meta description; Google bolds them in results." },
  no_faq_schema: { label: "No FAQ structured data", fix: "Add an FAQ section with FAQPage JSON-LD on service pages." },
  no_language_pair: { label: "No English/Arabic counterpart", fix: "Publish the page in both languages and link them with hreflang." },
};
