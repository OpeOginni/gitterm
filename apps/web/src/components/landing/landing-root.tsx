"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { startHandoff, startLanding } from "./engine";
import "./landing.css";

/**
 * The landing page root (`.lp`): scopes the demo styles and runs the demo engine. `handoff` runs
 * only the cloud handoff demo, for pages that show it without the rest of the landing page.
 */
export function LandingRoot({
  children,
  className,
  engine = "landing",
}: {
  children: ReactNode;
  className?: string;
  engine?: "landing" | "handoff";
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    return engine === "handoff" ? startHandoff(ref.current) : startLanding(ref.current);
  }, [engine]);
  return (
    <div ref={ref} className={cn("lp", className)}>
      {children}
    </div>
  );
}
