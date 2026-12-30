import { expect, it, vi } from "vitest"
import { closeAcpTransport, spawnAcpConnection } from "./acp-client.js"
import { runTransientSession } from "./transient-session.js"

vi.mock("./acp-client.js", () => ({
  createAcpApp: vi.fn(),
  spawnAcpConnection: vi.fn(),
  closeAcpTransport: vi.fn(),
}))

it.each([false, true])(
  "handles abort during spawn and unregisters probes even if cleanup fails (%s)",
  async (failClose) => {
    const controller = new AbortController()
    const activeProbes = new Set<() => Promise<void>>()
    const request = vi.fn()
    vi.mocked(spawnAcpConnection).mockImplementationOnce(() => {
      controller.abort(new Error("cancelled during spawn"))
      return {
        child: {},
        connection: { agent: { request }, closed: new Promise(() => {}) },
      } as unknown as ReturnType<typeof spawnAcpConnection>
    })
    if (failClose)
      vi.mocked(closeAcpTransport).mockRejectedValueOnce(
        new Error("close failed"),
      )
    await expect(
      runTransientSession(
        {
          preset: {
            presetId: "mock",
            command: process.execPath,
            channel: "binary",
            args: [],
          },
          cwd: process.cwd(),
          timeoutMs: 5000,
          signal: controller.signal,
          activeProbes,
        },
        async () => {},
      ),
    ).rejects.toThrow(failClose ? "close failed" : "cancelled during spawn")
    expect(request).not.toHaveBeenCalled()
    expect(activeProbes.size).toBe(0)
  },
)
