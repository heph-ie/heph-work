// Fixture DSH host plugin shaped like dsh-synapse's host entry:
// `inject: ['webServer', 'sessions']`, raw (req, res) webServer
// registrations, and `ctx.on('session/created' | 'session/event')`
// listeners. State is exposed over HTTP (/fixture/state, /fixture/reset)
// so the test and this module need not share a module instance.
export const state = {
  received: [],
  guardErrors: [],
  config: undefined,
  disposed: 0,
}

function resetState() {
  state.received = []
  state.guardErrors = []
  state.config = undefined
  state.disposed = 0
}

export const inject = ["webServer", "sessions"]

export default function apply(ctx, config) {
  state.config = config

  ctx.on("session/created", (session) => {
    state.received.push([
      "created",
      session.id,
      session.inheritedEventCount,
      session.header?.cwd,
    ])
  })
  ctx.on("session/event", (session, event) => {
    state.received.push(["event", session.id, event.seq, event.type])
  })

  ctx.webServer.register({
    kind: "exact",
    path: "/fixture/state",
    handler: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(state))
    },
  })
  ctx.webServer.register({
    kind: "exact",
    path: "/fixture/reset",
    handler: (_req, res) => {
      resetState()
      res.writeHead(204)
      res.end()
    },
  })
  ctx.webServer.register({
    kind: "exact",
    path: "/fixture/exact",
    handler: (_req, res) => {
      res.writeHead(201, { "x-fixture": "yes" })
      res.end("exact-body")
    },
  })
  ctx.webServer.register({
    kind: "prefix",
    path: "/fixture/api",
    handler: async (req, res) => {
      res.setHeader("content-type", "text/plain")
      res.write("prefix:")
      res.end(req.url ?? "")
    },
  })
  // Promise-returning handler that never calls end(): the adapter's
  // settle-on-settle fallback must still complete the response.
  ctx.webServer.register({
    kind: "exact",
    path: "/fixture/adapter",
    handler: async (_req, res) => {
      res.setHeader("x-adapter", "1")
      res.write("héllo")
    },
  })

  // Reserved-namespace guard lives in the shim, not the kernel.
  try {
    ctx.webServer.register({
      kind: "exact",
      path: "/api/evil",
      handler: () => {},
    })
  } catch (error) {
    state.guardErrors.push(String(error.message))
  }
  try {
    ctx.webServer.register({ kind: "prefix", path: "/", handler: () => {} })
  } catch (error) {
    state.guardErrors.push(String(error.message))
  }

  ctx.effect(
    () => () => {
      state.disposed += 1
    },
    "fixture.dispose",
  )
}
