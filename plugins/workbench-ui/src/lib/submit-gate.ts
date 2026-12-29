import type { DecisionGate } from "@heph/protocol"
import type { AppContextValue } from "../app-context.js"

export async function submitGate(
  { client, stores, t }: Pick<AppContextValue, "client" | "stores" | "t">,
  gate: DecisionGate,
  resolution: Record<string, unknown> | null,
) {
  const gateId = gate.id
  let result: DecisionGate
  if (resolution === null) {
    const cancelled = await client.call<boolean>("gate.cancel", { gateId })
    if (!cancelled) throw new Error(t.requestFailed)
    result = { ...gate, status: "cancelled" }
  } else {
    result = await client.call<DecisionGate>("gate.resolve", {
      gateId,
      resolution,
    })
  }
  // A newer event may have already settled or removed this gate.
  if (result?.id === gateId && result.status !== "pending") {
    stores.gate.set((gates) =>
      gates.map((item) =>
        item.id === gateId && item.status === "pending" ? result : item,
      ),
    )
  }
}
