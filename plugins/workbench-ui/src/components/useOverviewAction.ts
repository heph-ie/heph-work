import { formatErrorMessage, useKeyedMutation } from "@heph/ui"
import { useApp } from "../app-context.js"

export function useOverviewAction() {
  const { toast } = useApp()
  const { run, isPending } = useKeyedMutation()
  function report(error: unknown) {
    toast.show({ tone: "fail", title: formatErrorMessage(error) })
  }
  function perform(key: string, action: () => Promise<unknown>) {
    void run(key, action).catch(report)
  }
  return { perform, isPending, report }
}
