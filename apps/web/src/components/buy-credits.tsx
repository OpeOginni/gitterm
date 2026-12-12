"use client";

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { track } from "@/lib/analytics";
import { trpc } from "@/utils/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

export function BuyCredits({ balanceCents }: { balanceCents: number }) {
  const [amount, setAmount] = useState("10");
  const cents = Math.round(Number(amount) * 100);
  const valid = /^\d+(\.\d{1,2})?$/.test(amount) && cents >= 1000 && cents <= 100_000;
  const checkout = useMutation(trpc.billing.checkoutCredits.mutationOptions());
  const busy = checkout.isPending || checkout.isSuccess;

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button>
          <Plus className="size-4" />
          Add credits
        </Button>
      </DialogTrigger>
      <DialogContent className="w-[calc(100%-2rem)] sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Add credits</DialogTitle>
          <DialogDescription>Enter the amount to add to your balance.</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid || busy) return;
            track("checkout_started", { plan: "credits", source: "settings_billing" });
            checkout.mutate(
              { cents },
              {
                onSuccess(url) {
                  window.location.assign(url);
                },
              },
            );
          }}
        >
          <div className="space-y-2">
            <label htmlFor="credit-amount" className="text-sm font-medium">
              Amount in USD
            </label>
            <Input
              id="credit-amount"
              inputMode="decimal"
              className="text-right tabular-nums"
              onFocus={(event) => event.target.select()}
              value={amount}
              aria-describedby="credit-limits"
              aria-invalid={!valid}
              onChange={(event) => setAmount(event.target.value.replace(",", "."))}
            />
            <p id="credit-limits" className="text-sm text-fg-3">
              Enter $10 to $1,000, with up to two decimal places.
            </p>
          </div>
          <dl className="space-y-2 text-sm tabular-nums">
            <div className="flex justify-between text-fg-3">
              <dt>Current balance</dt>
              <dd>${(balanceCents / 100).toFixed(2)}</dd>
            </div>
            <div className="flex justify-between font-medium">
              <dt>Balance after payment</dt>
              <dd>{valid ? `$${((balanceCents + cents) / 100).toFixed(2)}` : "Pending amount"}</dd>
            </div>
          </dl>
          {checkout.isError && (
            <p role="alert" className="text-sm text-destructive">
              Couldn’t open checkout. Try again.
            </p>
          )}
          <Button type="submit" className="w-full" disabled={!valid || busy}>
            {busy ? "Opening checkout…" : "Continue to Polar"}
          </Button>
          <p className="text-center text-sm text-fg-3">Polar calculates any tax at checkout.</p>
        </form>
      </DialogContent>
    </Dialog>
  );
}
