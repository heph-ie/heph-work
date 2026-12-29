import type { Channel, Message, Thread } from "@heph/protocol"
import { isSubagentThread, mainRootThreadId } from "./project-helpers.js"
import { selectThreadActivity } from "./thread-activity.js"

export type Filter = "active" | "needs" | "unread" | "archived" | "runs"
export type Sort = "recent" | "created"

export function lastHumanSends(messages: readonly Message[]) {
  const byThread = new Map<string, string>()
  for (const message of messages) {
    if (
      message.authorType === "human" &&
      message.createdAt > (byThread.get(message.threadId) ?? "")
    )
      byThread.set(message.threadId, message.createdAt)
  }
  return byThread
}

type Input = Parameters<typeof selectThreadActivity>[0]

export function sidebarRows(
  channels: readonly Channel[],
  threads: readonly Thread[],
  sends: ReadonlyMap<string, string>,
  activity: Input,
  filter: Filter,
  sort: Sort,
  selected?: string,
) {
  const groups = Map.groupBy(
    threads.filter((th) => !isSubagentThread(th)),
    (th) => th.channelId,
  )
  function row(
    channel: Channel,
    thread: Thread | undefined,
    nested: boolean,
    family: Thread[],
  ) {
    const target = nested && thread ? thread : channel
    const summary = selectThreadActivity(
      activity,
      nested && thread ? thread.id : family.map((th) => th.id),
    )
    const archived = !!target.archivedAt
    const run = (target.origin ?? thread?.origin)?.kind === "automation"
    const temporary =
      run && !target.pinnedAt && selected === channel.id && filter === "active"
    const main =
      !nested &&
      channel.kind === "channel" &&
      /^(main|general)$/i.test(channel.name)
    const created = thread?.createdAt ?? ""
    const sent = family.reduce((latest, th) => {
      const time = sends.get(th.id) ?? ""
      return latest.localeCompare(time) > 0 ? latest : time
    }, "")
    const visible = {
      active: temporary || (!archived && (!run || !!target.pinnedAt)),
      archived,
      runs: run,
      needs: summary.humanGateCount > 0 || summary.status === "unseen_failed",
      unread: summary.unread && !archived,
    }[filter]
    return {
      target,
      channel,
      thread,
      nested,
      summary,
      archived,
      run,
      temporary,
      main,
      visible,
      date: sort === "created" ? created : sent || created,
    }
  }
  type Row = ReturnType<typeof row>
  function compare(a: Row, b: Row) {
    return (
      Number(b.main) - Number(a.main) ||
      (b.target.pinnedAt ?? "").localeCompare(a.target.pinnedAt ?? "") ||
      b.date.localeCompare(a.date) ||
      a.target.id.localeCompare(b.target.id)
    )
  }
  return channels
    .map((channel) => {
      const family = groups.get(channel.id) ?? []
      const id = mainRootThreadId(family, channel.id)
      const root = row(
        channel,
        family.find((th) => th.id === id),
        false,
        family,
      )
      const children = family
        .filter((th) => th.id !== id)
        .map((th) => row(channel, th, true, [th]))
        .filter(
          (child) =>
            child.visible &&
            (!root.archived || filter !== "active") &&
            (!root.run ||
              root.target.pinnedAt ||
              root.temporary ||
              filter !== "active"),
        )
        .sort(compare)
      return { ...root, children }
    })
    .sort(compare)
    .flatMap(({ children, ...root }) =>
      root.visible ? [root, ...children] : children,
    )
}

export type SidebarRow = ReturnType<typeof sidebarRows>[number]
