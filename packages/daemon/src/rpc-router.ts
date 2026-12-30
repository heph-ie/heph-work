import {
  GitTransportError,
  type Logger,
  RpcInvalidParamsError,
  RpcMethodNotFoundError,
  type RpcRegistryService,
} from "@heph/kernel"
import {
  RpcRequestSchema,
  type RpcResponse,
  RpcResponseSchema,
} from "@heph/protocol"

const ERROR_METHOD_NOT_FOUND = -32601
const ERROR_INVALID_PARAMS = -32602
const ERROR_INTERNAL = -32603

export class RpcBadRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = "RpcBadRequestError"
  }
}

/**
 * Dispatches `POST /api/rpc` bodies through the kernel-owned `ctx.rpc`
 * seam. Responses strictly honor the protocol's exactly-one-of rule:
 * `{ id, result }` OR `{ id, error: { code, message } }`.
 */
export class RpcRouter {
  constructor(
    private readonly rpc: RpcRegistryService,
    private readonly logger: Logger,
    private readonly admits: (method: string) => boolean,
  ) {}

  async handle(rawBody: string): Promise<RpcResponse> {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
    } catch {
      throw new RpcBadRequestError(400, "request body is not valid JSON")
    }
    const request = RpcRequestSchema.safeParse(parsed)
    if (!request.success) {
      throw new RpcBadRequestError(400, "request does not match RpcRequest")
    }
    const { id, method, params } = request.data
    if (this.rpc.isInternal(method)) {
      return RpcResponseSchema.parse({
        id,
        error: { code: ERROR_METHOD_NOT_FOUND, message: "Method not found" },
      })
    }
    if (!this.admits(method)) {
      return RpcResponseSchema.parse({
        id,
        error: { code: -32000, message: "Daemon not ready" },
      })
    }
    try {
      const result = await this.rpc.dispatch(method, params)
      return RpcResponseSchema.parse({ id, result: result ?? null })
    } catch (error) {
      if (error instanceof RpcInvalidParamsError) {
        const issue = (
          error.cause as {
            issues?: { path: PropertyKey[]; message: string }[]
          }
        )?.issues?.[0]
        const field = issue?.path.map(String).join(".")
        return RpcResponseSchema.parse({
          id,
          error: {
            code: ERROR_INVALID_PARAMS,
            message: issue
              ? `${field || "params"}: ${issue.message}`
              : error.message,
          },
        })
      }
      if (error instanceof RpcMethodNotFoundError) {
        return RpcResponseSchema.parse({
          id,
          error: { code: ERROR_METHOD_NOT_FOUND, message: error.message },
        })
      }
      if (error instanceof GitTransportError) {
        return RpcResponseSchema.parse({
          id,
          error: {
            code: ERROR_INTERNAL,
            message: error.code,
            data: { code: error.code },
          },
        })
      }
      this.logger(`rpc method "${method}" failed`, error)
      return RpcResponseSchema.parse({
        id,
        error: {
          code: ERROR_INTERNAL,
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }
}
