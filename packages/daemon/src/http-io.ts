import type { IncomingMessage, ServerResponse } from "node:http"

export class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`)
    this.name = "PayloadTooLargeError"
  }
}

export async function readBody(
  req: IncomingMessage,
  limit: number,
): Promise<Buffer> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let overflowed = false
    req.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > limit) {
        // Reject once and keep draining; destroying the socket here
        // would kill the connection before the 413 can be delivered.
        if (!overflowed) {
          overflowed = true
          reject(new PayloadTooLargeError(limit))
        }
        return
      }
      chunks.push(chunk)
    })
    req.on("error", reject)
    req.on("end", () => {
      if (!overflowed) {
        resolve(Buffer.concat(chunks))
      }
    })
  })
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(payload))
}
