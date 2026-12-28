import { EventEmitter } from "node:events"
import { expect, it, vi } from "vitest"
import { WebSocket } from "ws"
import { WsHub } from "./ws-hub.js"

function client() {
  return Object.assign(new EventEmitter(), {
    ping: vi.fn(),
    send: vi.fn(),
    terminate: vi.fn(),
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
  })
}
it("evicts missed pongs and stops heartbeat after the last disconnect", () => {
  vi.useFakeTimers()
  try {
    const hub = new WsHub(vi.fn())
    const alive = client(),
      dead = client()
    for (const socket of [alive, dead]) hub.add(socket as unknown as WebSocket)
    vi.advanceTimersByTime(30000)
    alive.emit("pong")
    vi.advanceTimersByTime(30000)
    expect(dead.terminate).toHaveBeenCalledOnce()
    expect(alive.ping).toHaveBeenCalledTimes(2)
    alive.emit("close")
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
it("disconnects a lagging client without delaying others", () => {
  const hub = new WsHub(vi.fn())
  const slow = client(),
    fast = client()
  slow.bufferedAmount = 16 * 1024 * 1024
  for (const socket of [slow, fast]) hub.add(socket as unknown as WebSocket)
  hub.publish({ type: "plugins.themesChanged" })
  expect(slow.send).not.toHaveBeenCalled()
  expect(slow.terminate).toHaveBeenCalledOnce()
  expect(fast.send).toHaveBeenCalledOnce()
  hub.close()
})
