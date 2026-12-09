// NAP (name, address, phone) consistency for local citations. Pure functions, used by the nap_check job
// (runner) and the Local SEO page. UAE phone formats are folded onto one national form, so
// "+971 4 123 4567", "00971-4-1234567" and "04 123 4567" compare equal.

export interface Nap { name: string | null; address: string | null; phone: string | null }
export interface NapFound { name: boolean | null; address: boolean | null; phone: boolean | null }
export type NapStatus = "match" | "partial" | "not_found";

/** National number without the country code or trunk 0 (UAE): "41234567", "501234567". Null when too short. */
export function normPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("00971")) d = d.slice(5);
  else if (d.startsWith("971") && d.length >= 11) d = d.slice(3);
  if (d.startsWith("0")) d = d.slice(1);
  return d.length >= 7 && d.length <= 12 ? d : null;
}

const LEGAL = new Set(["llc", "l", "fze", "fzco", "fz", "co", "company", "est", "establishment", "the", "and", "ltd", "dmcc"]);

/** Lower case, letters and digits only (Latin and Arabic), legal-form words dropped. */
export function normName(raw: string | null | undefined): string {
  return (raw ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9؀-ۿ]+/g, " ").split(" ").filter((w) => w && !LEGAL.has(w)).join(" ");
}

// address words that say nothing about where the business is
const ADDRESS_NOISE = new Set(["dubai", "uae", "united", "arab", "emirates", "street", "st", "road", "rd", "building", "bldg", "office",
  "shop", "no", "floor", "unit", "po", "box", "p", "o", "near", "the", "of", "al", "ae", "and"]);

/** The words that identify an address (area, street name, building), without generic ones. */
export function addressKeys(raw: string | null | undefined): string[] {
  return [...new Set(normName(raw).split(" ").filter((w) => w.length > 1 && !ADDRESS_NOISE.has(w) && !/^\d{1,2}$/.test(w)))];
}

/** At least 60% of the address's identifying words (and at least one) appear in the other text. */
export function addressMatches(canonical: string | null, other: string | null): boolean | null {
  const keys = addressKeys(canonical);
  if (!keys.length || !other) return null;
  const words = new Set(normName(other).split(" "));
  const hit = keys.filter((k) => words.has(k)).length;
  return hit >= 1 && hit / keys.length >= 0.6;
}

export function nameMatches(canonical: string | null, other: string | null): boolean | null {
  const a = normName(canonical), b = normName(other);
  if (!a || !b) return null;
  return a === b || ` ${b} `.includes(` ${a} `) || ` ${a} `.includes(` ${b} `);
}

export function phoneMatches(canonical: string | null, other: string | null): boolean | null {
  const a = normPhone(canonical), b = normPhone(other);
  if (!a || !b) return null;
  return a === b;
}

/** Phone numbers written in a page: runs of digits with spaces, dashes, dots or brackets, 7+ digits. */
export function phonesInText(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\+?\(?\d[\d\s().-]{6,22}\d/g)) {
    const n = normPhone(m[0]);
    if (n) out.add(n);
  }
  // tel: links often carry the number without formatting
  for (const m of text.matchAll(/tel:([+\d%\s().-]{7,30})/gi)) {
    const n = normPhone(decodeURIComponent(m[1]));
    if (n) out.add(n);
  }
  return [...out];
}

/** Does a page (HTML or text) show the business's name, phone and address? */
export function findNapInText(canonical: Nap, text: string): NapFound {
  const plain = text.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&nbsp;/g, " ").replace(/&#39;|&apos;/g, "'");
  const phone = normPhone(canonical.phone);
  const name = normName(canonical.name);
  return {
    name: name ? ` ${normName(plain)} `.includes(` ${name} `) : null,
    // tel: links live in attributes, so phones are read from the raw HTML as well as the text
    phone: phone ? phonesInText(plain).includes(phone) || phonesInText(text).includes(phone) : null,
    address: addressMatches(canonical.address, plain),
  };
}

/** Compares details someone copied from a listing with the business's own. */
export function compareNap(canonical: Nap, listed: Nap): NapFound {
  return {
    name: nameMatches(canonical.name, listed.name),
    phone: phoneMatches(canonical.phone, listed.phone),
    address: addressMatches(canonical.address, listed.address),
  };
}

/** match: every known part agrees; partial: some do; not_found: none. Unknown parts (null) are ignored. */
export function napStatus(f: NapFound): NapStatus | null {
  const known = [f.name, f.phone, f.address].filter((v): v is boolean => v !== null);
  if (!known.length) return null;
  const ok = known.filter(Boolean).length;
  return ok === known.length ? "match" : ok > 0 ? "partial" : "not_found";
}

/** The business's own details: Settings first, then the Google Business Profile. */
export function canonicalNap(
  settings: { business_name?: string | null; business_phone?: string | null; business_address?: string | null } | null,
  gbp: { title?: string | null; primary_phone?: string | null; address?: string | null } | null,
): Nap & { source: { name: string | null; phone: string | null; address: string | null } } {
  const pick = (a: string | null | undefined, b: string | null | undefined) => (a?.trim() ? [a.trim(), "settings"] : b?.trim() ? [b.trim(), "gbp"] : [null, null]);
  const [name, ns] = pick(settings?.business_name, gbp?.title);
  const [phone, ps] = pick(settings?.business_phone, gbp?.primary_phone);
  const [address, as] = pick(settings?.business_address, gbp?.address);
  return { name, phone, address, source: { name: ns, phone: ps, address: as } };
}
