import type { HistoryPage, HistoryQuery } from "../../src/shared/history-query";
import type { SurfaceClient } from "../../src/shared/surface-client";

export type TooltipHistoryQuery = Omit<HistoryQuery, "clientId" | "token">;
export type TooltipHistoryRequester = (
  query: TooltipHistoryQuery,
) => Promise<HistoryPage>;

/**
 * Binds bounded Tooltip page requests to one surface client. Every requester
 * owns a stable query client ID and a monotonically increasing token so the
 * runtime's query scheduler can drop superseded requests.
 */
export function createTooltipHistoryRequester(
  client: Pick<SurfaceClient, "queryHistory">,
): TooltipHistoryRequester {
  const clientId = `tooltip-${Math.random().toString(36).slice(2)}`;
  let token = 0;
  return (query) => client.queryHistory({ ...query, clientId, token: ++token });
}

/** Loads the full payload content for one Tooltip item. */
export async function loadTooltipPayloadContent(
  client: Pick<SurfaceClient, "getPayload">,
  id: string,
): Promise<string> {
  const response = await client.getPayload(id);
  if (!response.success || !response.payload)
    throw new Error(response.error || "Clipboard payload unavailable");
  return response.payload.content;
}
