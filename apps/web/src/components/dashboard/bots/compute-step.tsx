"use client";

import Image from "next/image";
import { cn } from "@/lib/utils";
import { getIcon } from "../create-instance/types";
import { choiceTile } from "./step";

/** `ownAccount`: sandboxes here run and bill on the user's own account. */
export type ComputeOption = { key: string; name: string; ownAccount?: boolean };

/** Where new sandboxes run. Your default is pre-selected; regions and sizes stay default. */
export function ComputeStepBody({
  options,
  selected,
  defaultKey,
  onSelect,
}: {
  options: ComputeOption[];
  selected: string | null;
  defaultKey: string | null;
  onSelect: (provider: string) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-2.5 xl:grid-cols-3" role="radiogroup">
      {options.map((option) => {
        const isSelected = option.key === selected;
        const note = [
          option.key === defaultKey && "Your default",
          option.ownAccount && "Your account",
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <button
            key={option.key}
            type="button"
            role="radio"
            aria-checked={isSelected}
            onClick={() => onSelect(option.key)}
            className={cn(choiceTile(isSelected), "flex min-w-0 items-center gap-3 px-3.5 py-3")}
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-fill max-sm:size-8">
              <Image
                src={getIcon(option.key)}
                alt=""
                width={18}
                height={18}
                className="size-[18px] object-contain"
              />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] font-medium text-fg">{option.name}</span>
              {note ? <span className="block truncate text-[13px] text-fg-3">{note}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
