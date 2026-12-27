export default function apply(ctx) {
  ctx.rpc.register({
    method: "sample.hello",
    handler: () => ({ greeting: "hello from native plugin", version: "1.0.0" }),
  })
}
