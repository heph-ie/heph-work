import type { StoreDomainEvent } from "@heph/protocol"
import { useEffect, useRef } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import type { Dictionary } from "../i18n/index.js"
import type { WorkbenchStores } from "../stores.js"
import { getDesktopBridge, type NotificationRoute } from "./desktop.js"
import {
  claimLiveNotifications,
  type DevicePreferences,
  playNotificationChime,
} from "./preferences.js"

// The current daemon represents failed turns as turn.completed with a
// failed status and emits .raised for new gates and questions.
type EventAlias<T extends StoreDomainEvent["type"], Name extends string> = Omit<
  Extract<StoreDomainEvent, { type: T }>,
  "type"
> & { type: Name }
type LiveEvent =
  | StoreDomainEvent
  | EventAlias<"gate.raised", "gate.created">
  | EventAlias<"delegated_question.raised", "delegated_question.created">
  | EventAlias<"turn.completed", "turn.failed">

interface Alert {
  route: NotificationRoute
  title: string
  body: string
  tone: "info" | "warn" | "fail"
}

function alertFor(
  event: LiveEvent,
  stores: WorkbenchStores,
  prefs: DevicePreferences,
  t: Dictionary,
): Alert | undefined {
  switch (event.type) {
    case "turn.completed":
    case "turn.failed": {
      const { turn } = event.payload
      const failed = event.type === "turn.failed" || turn.status === "failed"
      if (
        failed
          ? !prefs.notifySubagentFail
          : turn.status !== "completed" || !prefs.notifyTurnDone
      )
        return
      const thread = stores.thread
        .getSnapshot()
        .find((item) => item.id === turn.threadId)
      if (!thread) return
      const agent = stores.agent
        .getSnapshot()
        .find((item) => item.id === turn.agentProfileId)
      return {
        title: failed ? t.notifySubagentFail : t.notifyTurnDone,
        body: thread.title || agent?.name || turn.agentProfileId,
        route: {
          kind: "channel",
          threadId: thread.id,
          channelId: thread.channelId,
        },
        tone: failed ? "fail" : "info",
      }
    }
    case "gate.created":
    case "gate.raised":
    case "delegated_question.created":
    case "delegated_question.raised": {
      if (!prefs.notifyNeedsYou) return
      const item =
        "gate" in event.payload
          ? event.payload.gate
          : event.payload.delegatedQuestion
      if (item.status !== "pending") return
      return {
        title: t.needsYou,
        body: "title" in item ? item.title : item.question,
        route: { kind: "needs-you" },
        tone: "warn",
      }
    }
  }
}

function showAlert(
  { route, title, body, tone }: Alert,
  sound: boolean,
  navigate: (route: NotificationRoute) => void,
) {
  const desktop = getDesktopBridge()
  if (sound) playNotificationChime(tone)
  if (route.kind === "needs-you") void desktop?.bounceDock?.()?.catch(() => {})
  // Silence the system tone so the user's sound choice also applies on web.
  if (desktop?.notify) {
    void desktop.notify({ route, title, body, silent: true })?.catch(() => {})
  } else if (
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    try {
      const notice = new Notification(title, { body, silent: true })
      notice.onclick = () => {
        window.focus()
        navigate(route)
        notice.close()
      }
    } catch {
      // Some mobile browsers expose Notification but reject its constructor.
    }
  }
}

export function useNotifications() {
  const { client, stores, preferences, navigate, hydrated, t } = useApp()
  const gates = useStore(stores.gate)
  const questions = useStore(stores.delegatedQuestion)
  const count =
    preferences.dockBadgeEnabled && hydrated
      ? gates.filter((item) => item.status === "pending").length +
        questions.filter((item) => item.status === "pending").length
      : 0
  const seen = useRef(new Set<string>())

  useEffect(() => {
    void getDesktopBridge()
      ?.setBadgeCount?.(count)
      ?.catch(() => {})
  }, [count])
  useEffect(
    () =>
      getDesktopBridge()?.onNotificationClick?.(({ route }) => navigate(route)),
    [navigate],
  )
  useEffect(claimLiveNotifications, [])
  useEffect(() => {
    if (!hydrated) return
    return client.subscribeEvents?.((event: LiveEvent) => {
      const alert = alertFor(event, stores, preferences, t)
      if (!alert || seen.current.has(event.id)) return
      seen.current.add(event.id)
      if (seen.current.size > 1024) {
        const oldest = seen.current.values().next()
        if (!oldest.done) seen.current.delete(oldest.value)
      }
      if (
        !preferences.notificationsEnabled ||
        (!document.hidden && document.hasFocus())
      )
        return
      showAlert(alert, preferences.notificationSound, navigate)
    })
  }, [client, hydrated, stores, preferences, t, navigate])
}
