/** @vitest-environment jsdom */

import { expect, it, vi } from "vitest"
import { createClientKernel } from "./client-kernel.js"
import { loadClientPlugins } from "./main.js"
import type { DaemonRpcClient } from "./rpc-client.js"
import { createWorkbenchStores } from "./stores.js"

it("isolates import, validation and mount failures and clears stale errors", async () => {
  const stores = createWorkbenchStores()
  stores.daemon.set((state) => ({
    ...state,
    endpoint: { url: "http://localhost" },
  }))
  const kernel = createClientKernel(stores)
  const modules = {
    broken: 'throw new Error("import failed")',
    invalid: "export default {}",
    sync: 'export function apply() { throw new Error("sync failed") }',
    async: 'export async function apply() { throw new Error("async failed") }',
  }
  const entries = Object.entries(modules).map(([id, source]) => ({
    id,
    url: `data:text/javascript,${encodeURIComponent(source)}`,
  }))
  const client = {
    call: vi.fn().mockResolvedValueOnce(entries).mockResolvedValue([]),
    resourceUrl: (url: string) => url,
  } as unknown as DaemonRpcClient
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const load = () => loadClientPlugins(kernel, client, stores, () => true)
  try {
    await load()
    await vi.waitFor(() => {
      expect(stores.clientPluginErrors.getSnapshot()).toEqual({
        broken: "import failed",
        invalid: expect.stringContaining("no apply"),
        sync: "sync failed",
        async: "async failed",
      })
    })
    await load()
    expect(stores.clientPluginErrors.getSnapshot()).toEqual({})
  } finally {
    log.mockRestore()
    await kernel.dispose()
  }
})
