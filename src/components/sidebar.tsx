"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ComponentType } from "react";
import {
  Activity, Bot, ChartColumn, ChartLine, ClipboardCheck, FileText, Globe, KeyRound, LayoutDashboard,
  Link2, Mail, Map, MapPin, Menu, Network, Rocket, SearchCheck, Settings, Split, Swords, Wrench, X,
} from "lucide-react";
import { CURRENT_PHASE, GROUPS, MODULES, hrefFor } from "@/lib/modules";
import { cn } from "@/lib/utils";

const ICONS: Record<string, ComponentType<{ className?: string }>> = {
  "": LayoutDashboard, assistant: Bot, opportunities: Rocket, "search-console": SearchCheck, analytics: ChartColumn, keywords: KeyRound,
  content: FileText, "internal-links": Network, cannibalization: Split, technical: Wrench, indexing: Map,
  "ai-search": Globe, backlinks: Link2, "local-seo": MapPin, competitors: Swords, approvals: ClipboardCheck, reports: Mail,
  activity: Activity, settings: Settings,
};

function NavList({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav className="flex flex-col gap-5 px-3 pb-6" aria-label="Main">
      {GROUPS.map((group) => (
        <div key={group}>
          <p className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-ink-400">{group}</p>
          <ul className="flex flex-col gap-0.5">
            {MODULES.filter((m) => m.group === group).map((m) => {
              const href = hrefFor(m);
              const active = href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(href + "/");
              const Icon = ICONS[m.slug] ?? ChartLine;
              const later = m.phase > CURRENT_PHASE;
              return (
                <li key={m.slug}>
                  <Link
                    href={href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm transition",
                      active ? "bg-ink-800 font-medium text-white" : "text-ink-300 hover:bg-ink-800/60 hover:text-white",
                    )}
                  >
                    <Icon className={cn("size-4 shrink-0", active ? "text-red-500" : "")} />
                    <span className="truncate">{m.label}</span>
                    {later && <span className="ms-auto text-[10px] text-ink-500">P{m.phase}</span>}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

function Brand() {
  return (
    <div className="flex items-center gap-2.5 px-5 py-5">
      <span className="grid size-8 place-items-center rounded-lg bg-primary text-sm font-bold text-white">TT</span>
      <div className="leading-tight">
        <p className="text-sm font-semibold text-white">Top Tier SEO</p>
        <p className="text-[11px] text-ink-400">toptiertechservices.com</p>
      </div>
    </div>
  );
}

export function Sidebar({ footer }: { footer: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <aside className="fixed inset-y-0 start-0 z-30 hidden w-64 flex-col bg-ink-950 lg:flex">
        <Brand />
        <div className="flex-1 overflow-y-auto"><NavList /></div>
        <div className="border-t border-ink-800 p-3">{footer}</div>
      </aside>

      <div className="sticky top-0 z-30 flex items-center justify-between bg-ink-950 pe-3 lg:hidden">
        <Brand />
        <button
          type="button"
          aria-label={open ? "Close menu" : "Open menu"}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="rounded-lg p-2 text-white hover:bg-ink-800"
        >
          {open ? <X className="size-5" /> : <Menu className="size-5" />}
        </button>
      </div>
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <button type="button" aria-label="Close menu" className="absolute inset-0 bg-black/40" onClick={() => setOpen(false)} />
          <div className="absolute inset-y-0 start-0 flex w-72 flex-col bg-ink-950">
            <Brand />
            <div className="flex-1 overflow-y-auto"><NavList onNavigate={() => setOpen(false)} /></div>
            <div className="border-t border-ink-800 p-3">{footer}</div>
          </div>
        </div>
      )}
    </>
  );
}
