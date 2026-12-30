import type {
  AgentAvatar as AgentAvatarModel,
  ExplicitDelegationTarget,
} from "@heph/protocol"
import { isImeCompositionKey } from "@heph/ui"
import { type Editor, Node } from "@tiptap/core"
import type { Node as DocNode } from "@tiptap/pm/model"
import {
  EditorContent,
  type NodeViewProps,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
} from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { FileText } from "lucide-react"
import {
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react"
import { resolveAgentIdentity } from "../lib/agent-identity.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import {
  SlashCommandPill,
  type SlashSource,
} from "../primitives/SlashCommandPill.js"

export interface ChipAttrs {
  kind: "agent" | "engine" | "file" | "command"
  source?: SlashSource
  id: string
  label: string
  token: string
  path?: string
  avatar?: AgentAvatarModel
  providerId?: string
  artifactId?: string
}

function Chip({ node, selected }: NodeViewProps) {
  const { kind, source, label, path, providerId, avatar } =
    node.attrs as ChipAttrs
  const { brandId } = resolveAgentIdentity({ providerId, label })
  return (
    <NodeViewWrapper
      as="span"
      data-chip-kind={kind}
      data-chip-id={node.attrs.id}
      className="inline-flex align-baseline mx-0.5 select-none"
      style={{ outline: selected ? "1px solid var(--accent-bg)" : undefined }}
    >
      {kind === "command" ? (
        <SlashCommandPill name={label} source={source} />
      ) : kind === "agent" || kind === "engine" ? (
        <span className="inline-flex items-center gap-1 rounded-[5px] bg-accent-soft px-1.5 py-[1px] text-[13px] font-medium text-accent-text shadow-hairline">
          {kind === "agent" ? (
            <AgentAvatar
              kind="role"
              avatar={avatar}
              name={label}
              providerId={brandId ?? "?"}
              size="xs"
            />
          ) : (
            <AgentIcon agentId={brandId ?? "?"} label={label} size={12} />
          )}
          @{label}
        </span>
      ) : (
        <span
          title={path || label}
          className="inline-flex items-center gap-1 rounded-[5px] bg-status-run px-1.5 py-[1px] font-mono text-[12px] font-medium text-status-run-fg shadow-hairline"
        >
          <FileText
            aria-hidden
            className="shrink-0"
            size={12}
            strokeWidth={1.75}
          />
          {label}
        </span>
      )}
    </NodeViewWrapper>
  )
}

const mentionChip = Node.create({
  name: "mentionChip",
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: "file" },
      source: { default: null },
      id: { default: "" },
      label: { default: "" },
      token: { default: "" },
      path: { default: null },
      avatar: { default: null },
      providerId: { default: null },
      artifactId: { default: null },
    }
  },
  renderHTML({ node }) {
    return ["span", {}, node.attrs.token]
  },
  renderText({ node }) {
    return node.attrs.token
  },
  addNodeView() {
    return ReactNodeViewRenderer(Chip, { as: "span" })
  },
})

const extensions = [
  StarterKit.configure({
    heading: false,
    blockquote: false,
    codeBlock: false,
    code: false,
    bold: false,
    italic: false,
    strike: false,
    underline: false,
    link: false,
    bulletList: false,
    orderedList: false,
    listItem: false,
    listKeymap: false,
    horizontalRule: false,
    dropcursor: false,
    gapcursor: false,
    trailingNode: false,
  }),
  mentionChip,
]

export function serializeDoc(doc: DocNode, end = doc.content.size) {
  return doc.textBetween(0, end, "\n", (node) =>
    node.type.name === "mentionChip" ? node.attrs.token : "\n",
  )
}

function setText(editor: Editor, text: string, append = false) {
  editor
    .chain()
    .setContent({
      type: "doc",
      content: [
        ...(append && !editor.isEmpty ? (editor.getJSON().content ?? []) : []),
        ...text.split(/\r?\n/).map((line) => ({
          type: "paragraph",
          content: line ? [{ type: "text", text: line }] : [],
        })),
      ],
    })
    .command(({ tr, commands }) =>
      commands.setTextSelection(tr.doc.content.size - 1),
    )
    .run()
}

export interface ComposerMentions {
  mentionedAgentIds?: string[]
  delegationTargets?: ExplicitDelegationTarget[]
}

function readMentions(doc: DocNode, leadAgentId?: string): ComposerMentions {
  let mentionsLead = false
  const targets = new Map<string, ExplicitDelegationTarget>()
  doc.descendants((node) => {
    if (node.type.name !== "mentionChip") return
    const { kind, id, label } = node.attrs as ChipAttrs
    if (kind === "agent") {
      if (id === leadAgentId) mentionsLead = true
      else targets.set(`agent:${id}`, { kind, agentProfileId: id, label })
    } else if (kind === "engine") {
      targets.set(`engine:${id}`, { kind, providerId: id, label })
    }
  })
  return {
    ...(mentionsLead && leadAgentId
      ? { mentionedAgentIds: [leadAgentId] }
      : {}),
    ...(targets.size ? { delegationTargets: [...targets.values()] } : {}),
  }
}

export interface RichComposerHandle {
  getMentions(leadAgentId?: string): ComposerMentions
  getText(): string
  setText(text: string): void
  appendText(text: string): void
  getSnapshot(): ReturnType<Editor["getJSON"]> | null
  restoreSnapshot(snapshot: ReturnType<Editor["getJSON"]> | null): void
  clear(keepUploads?: boolean): void
  focus(): void
  insertChip(attrs: ChipAttrs): void
  replaceQueryBeforeCaret(triggerChar: string, attrs?: ChipAttrs): void
  getTextBeforeCaret(): string
}

interface Props {
  menuId?: string
  activeOptionId?: string
  ref: Ref<RichComposerHandle>
  placeholder: string
  onChange(text: string, before: string): void
  onKeyDown(event: KeyboardEvent): void
  onPaste(files: File[]): void
  onChipsChange(ids: Set<string>, hasMentions: boolean): void
}

export function RichComposerEditor({ ref, ...props }: Props) {
  const latest = useRef(props)
  latest.current = props
  const [empty, setEmpty] = useState(true)
  const editor = useEditor({
    extensions,
    editorProps: {
      attributes: {
        "data-testid": "composer-input",
        "data-bare-input": "",
        "aria-label": props.placeholder,
        placeholder: props.placeholder,
        role: "textbox",
        "aria-multiline": "true",
        "aria-autocomplete": "list",
        "aria-expanded": String(Boolean(props.activeOptionId)),
        ...(props.activeOptionId && props.menuId
          ? {
              "aria-controls": props.menuId,
              "aria-activedescendant": props.activeOptionId,
            }
          : {}),
        class:
          "max-h-[160px] min-h-[40px] w-full overflow-y-auto whitespace-pre-wrap text-[14.5px] leading-[1.55] text-ink-primary outline-none",
      },
      handleDOMEvents: {
        keydown(_, event) {
          if (isImeCompositionKey(event)) return true
          latest.current.onKeyDown(event)
          return event.defaultPrevented
        },
        paste(_, event) {
          const files = Array.from(event.clipboardData?.files ?? [])
          if (!files.length) return false
          event.preventDefault()
          latest.current.onPaste(files)
          return true
        },
        drop(_, event) {
          return Boolean(event.dataTransfer?.files.length)
        },
      },
    },
    onTransaction({ editor, transaction }) {
      if (!transaction.docChanged && !transaction.selectionSet) return
      const { doc, selection } = editor.state
      if (transaction.docChanged) {
        setEmpty(editor.isEmpty)
        const ids = new Set<string>()
        let hasMentions = false
        doc.descendants((node) => {
          if (node.type.name !== "mentionChip") return
          if (node.attrs.artifactId) ids.add(node.attrs.artifactId)
          if (node.attrs.kind === "agent" || node.attrs.kind === "engine")
            hasMentions = true
        })
        latest.current.onChipsChange(ids, hasMentions)
      }
      latest.current.onChange(
        serializeDoc(doc),
        selection.$from.parent.textBetween(
          0,
          selection.$from.parentOffset,
          "",
          (node) => (node.type.name === "mentionChip" ? "\uFFFC" : "\n"),
        ),
      )
    },
  })

  // Expose a plain-text value for form integrations dispatching change events.
  useEffect(() => {
    if (!editor) return
    const dom = editor.view.dom
    Object.defineProperty(dom, "placeholder", {
      configurable: true,
      get: () => dom.getAttribute("placeholder"),
    })
    let pending: string | undefined
    Object.defineProperty(dom, "value", {
      configurable: true,
      get: () => pending ?? serializeDoc(editor.state.doc),
      set: (value: string) => {
        pending = value
      },
    })
    function sync() {
      if (pending === undefined) return
      const text = pending
      pending = undefined
      setText(editor, text)
    }
    dom.addEventListener("change", sync)
    dom.addEventListener("input", sync)
    return () => {
      dom.removeEventListener("change", sync)
      dom.removeEventListener("input", sync)
      Reflect.deleteProperty(dom, "value")
      Reflect.deleteProperty(dom, "placeholder")
    }
  }, [editor])

  useImperativeHandle(ref, () => {
    function insert(attrs: ChipAttrs | undefined, trigger?: string) {
      if (!editor) return
      const { from, to, $from } = editor.state.selection
      const before = $from.parent.textBetween(0, $from.parentOffset, "", "\n")
      const start =
        trigger === "/"
          ? before.search(/\/\S*$/)
          : trigger
            ? before.lastIndexOf(trigger)
            : before.length
      if (start < 0) return
      const range = { from: from - before.length + start, to }
      if (!attrs) {
        editor.commands.deleteRange(range)
        return
      }
      const content = [
        { type: "mentionChip", attrs },
        { type: "text", text: " " },
      ]
      if (!trigger && /\S$/.test(before))
        content.unshift({ type: "text", text: " " })
      editor.commands.insertContentAt(range, content)
      editor.view.focus()
    }
    return {
      getMentions: (leadAgentId) =>
        editor ? readMentions(editor.state.doc, leadAgentId) : {},
      getText: () => (editor ? serializeDoc(editor.state.doc) : ""),
      getTextBeforeCaret: () =>
        editor
          ? serializeDoc(editor.state.doc, editor.state.selection.from)
          : "",
      setText: (text) => {
        if (editor) setText(editor, text)
      },
      appendText: (text) => {
        if (editor) setText(editor, text, true)
      },
      getSnapshot: () => (editor ? editor.getJSON() : null),
      restoreSnapshot: (snapshot) => {
        if (!editor || !snapshot) return
        editor.commands.setContent(snapshot, { emitUpdate: true })
        setEmpty(editor.isEmpty)
      },
      clear: (keepUploads) => {
        if (!editor) return
        const files: ReturnType<DocNode["toJSON"]>[] = []
        if (keepUploads) {
          editor.state.doc.descendants((node) => {
            if (node.type.name === "mentionChip" && node.attrs.artifactId)
              files.push(node.toJSON())
          })
        }
        if (files.length) {
          editor.commands.setContent({
            type: "doc",
            content: [{ type: "paragraph", content: files }],
          })
        } else editor.commands.clearContent(true)
        setEmpty(editor.isEmpty)
      },
      focus: () => editor?.view.focus(),
      insertChip: (attrs) => insert(attrs),
      replaceQueryBeforeCaret: (trigger, attrs) => insert(attrs, trigger),
    }
  }, [editor])
  return (
    <div className="relative">
      {empty && (
        <span className="pointer-events-none absolute inset-x-0 top-0 text-[14px] leading-[1.5] text-ink-placeholder">
          {props.placeholder}
        </span>
      )}
      <EditorContent editor={editor} />
    </div>
  )
}
