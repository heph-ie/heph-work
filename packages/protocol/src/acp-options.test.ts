import { expect, it } from "vitest"
import { projectAcpOptions } from "./acp-options.js"

it("prefers the model picker over legacy metadata and projects only reasoning controls", () => {
  const options = [{ value: "low", description: "opaque provider metadata" }]
  expect(
    projectAcpOptions({
      models: { currentModelId: "old", availableModels: [{ modelId: "old" }] },
      configOptions: [
        {
          id: "pick",
          category: "model",
          currentValue: "new",
          options: [{ value: "new", name: "New" }],
        },
        { id: "effort", currentValue: "low", options },
        { id: "mode", options, currentValue: "" },
        { id: "reasoning_effort", category: "mode", options },
        { id: "permission_policy", options },
      ],
    }),
  ).toEqual({
    currentModel: "new",
    availableModels: [{ modelId: "new", name: "New" }],
    configOptions: [
      {
        id: "effort",
        name: "effort",
        currentValue: "low",
        options: [{ value: "low", name: "low" }],
      },
    ],
  })
})

it("keeps legacy model IDs and omits stale choices if the probe is unavailable", () => {
  const models = { currentModelId: "a", availableModels: [{ modelId: "a" }] }
  expect(projectAcpOptions({ models })).toMatchObject({
    currentModel: "a",
    availableModels: [{ modelId: "a", name: "a" }],
  })
  expect(
    projectAcpOptions({ available: false, models }).availableModels,
  ).toEqual([])
})
