import { openDatabase } from "@core/dsh-compat"

export function boot() {
  return openDatabase(":memory:")
}
