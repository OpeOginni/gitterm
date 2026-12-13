import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Hover (or keyboard focus inside) draws a gold line along a cell's top, then down its right
 * edge, as one stroke; leaving undraws it in reverse. The cell must be `relative`, and its own
 * `::before` and `::after` stay free for this.
 */
const DRAW_EDGE =
  "transition-colors before:absolute before:-inset-x-px before:-top-px before:h-0.5 before:origin-left before:scale-x-0 before:bg-primary before:transition-transform before:delay-[220ms] before:duration-[400ms] before:ease-[cubic-bezier(0.22,1,0.36,1)] after:pointer-events-none after:absolute after:-top-px after:-right-px after:-bottom-px after:w-0.5 after:origin-top after:scale-y-0 after:bg-primary after:transition-transform after:delay-0 after:duration-[360ms] after:ease-[cubic-bezier(0.22,1,0.36,1)] focus-within:before:scale-x-100 focus-within:before:delay-0 focus-within:after:scale-y-100 focus-within:after:delay-[300ms] hover:bg-[#131317] hover:before:scale-x-100 hover:before:delay-0 hover:after:scale-y-100 hover:after:delay-[300ms]";

/**
 * A hairline grid of short title-and-text cells, with the gold edge drawn on hover. Three
 * columns, two on tablets, one on phones; `className` changes the columns.
 */
export function TextCells({
  items,
  className,
  heading: Heading = "h3",
}: {
  items: ReadonlyArray<{ title: string; body: ReactNode }>;
  className?: string;
  /** The cells' heading level, to fit the page outline. */
  heading?: "h2" | "h3";
}) {
  return (
    <div
      className={cn(
        "grid grid-cols-3 gap-px border border-line bg-line max-[900px]:grid-cols-2 max-[560px]:grid-cols-1 [&>*]:bg-background",
        className,
      )}
    >
      {items.map((item) => (
        <div
          key={item.title}
          className={cn(
            "relative px-6 pt-6 pb-7 max-[640px]:px-[18px] max-[640px]:py-5",
            DRAW_EDGE,
          )}
        >
          <Heading className="m-0 mb-2 text-[16.5px] font-medium text-fg">{item.title}</Heading>
          <p className="m-0 text-[15px] leading-[1.6] text-fg-3 [&_code]:text-fg">{item.body}</p>
        </div>
      ))}
    </div>
  );
}
