export function unsupported(operation: string): never {
  throw Object.assign(new Error(`Unsupported DSH operation: ${operation}`), {
    code: "UNSUPPORTED_OPERATION",
    operation,
  })
}
