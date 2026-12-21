"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { queryClient, trpc } from "@/utils/trpc";

/** Adds a connection to every workspace you create, unless a create leaves defaults off. */
export function DefaultConnectionSwitch({ id, name }: { id: string; name: string }) {
  const listQuery = trpc.integrations.connections.list.queryOptions();
  const { data: connections = [] } = useQuery(listQuery);
  const isDefault = connections.find((connection) => connection.id === id)?.isDefault ?? false;
  const setDefault = useMutation(
    trpc.integrations.connections.setDefault.mutationOptions({
      onSuccess: () => queryClient.invalidateQueries({ queryKey: listQuery.queryKey }),
      onError: (error) => toast.error(error.message),
    }),
  );

  return (
    <label
      className="flex cursor-pointer items-center gap-2 text-[12.5px] whitespace-nowrap text-fg-3"
      title="Added to every workspace you create. The CLI's --no-default-connections leaves it off."
    >
      <Switch
        checked={isDefault}
        disabled={setDefault.isPending}
        aria-label={`Add ${name} to every new workspace`}
        onCheckedChange={(enabled) => setDefault.mutate({ id, enabled })}
      />
      Always add
    </label>
  );
}
