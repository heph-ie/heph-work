import { defineHostPlugin } from "@heph/plugin-sdk/host"

export default defineHostPlugin((ctx) => {
  const count = () => ctx.storage.readJson("count.json") ?? 0
  ctx.rpc.register({ method: "sample.count", handler: count })
  ctx.commands.register({
    name: "sample",
    description: "Increment the sample counter",
    handler() {
      ctx.storage.writeJson("count.json", count() + 1)
      return { ok: true, text: String(count()) }
    },
  })
})
