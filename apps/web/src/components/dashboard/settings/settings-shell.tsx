"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import type { Route } from "next";
import { usePathname } from "next/navigation";
import { DashboardShell } from "@/components/dashboard/shell";
import { SETTINGS_TABS } from "@/components/dashboard/sidebar/nav-config";
import { cn } from "@/lib/utils";

export function SettingsShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <DashboardShell>
      <div className="mx-auto max-w-4xl">
        <nav
          aria-label="Settings"
          className="-mx-4 mb-8 flex gap-5 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden"
        >
          {SETTINGS_TABS.map((tab) => (
            <Link
              key={tab.href}
              href={tab.href as Route}
              ref={(link) => {
                if (pathname === tab.href)
                  link?.scrollIntoView({ block: "nearest", inline: "center" });
              }}
              aria-current={pathname === tab.href ? "page" : undefined}
              className={cn(
                "shrink-0 border-b-2 py-2 text-[14px] font-medium transition-colors",
                pathname === tab.href
                  ? "border-primary text-fg"
                  : "border-transparent text-fg-3 hover:text-fg",
              )}
            >
              {tab.label}
            </Link>
          ))}
        </nav>
        {children}
      </div>
    </DashboardShell>
  );
}
