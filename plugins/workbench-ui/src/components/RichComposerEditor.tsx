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
import {
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react"
import { isImeCompositionKey } from "../lib/ime.js"
import { AgentIcon } from "../primitives/AgentIcon.js"

export interface ChipAttrs {
  kind: "agent" | "file" | "command"
  source?: "agent" | "skill" | "mcp"
  id: string
  label: string
  token: string
  path?: string
  providerId?: string
  artifactId?: string
}

function Chip({ node, selected }: NodeViewProps) {
  const { kind, source, label, path, providerId } = node.attrs as ChipAttrs
  return (
    <NodeViewWrapper
      as="span"
      className="inline-flex align-baseline mx-0.5 select-none"
      style={{ outline: selected ? "1px solid var(--accent-bg)" : undefined }}
    >
      {kind === "command" ? (
        <span
          className={`inline-flex items-center gap-1 rounded-full px-1.5 py-px font-mono text-[12px] font-medium ${source === "skill" ? "bg-status-warn text-status-warn-fg shadow-[inset_0_0_0_0.5px_rgba(183,127,112,0.28)]" : source === "mcp" ? "bg-status-done text-status-done-fg shadow-[inset_0_0_0_0.5px_rgba(122,138,113,0.28)]" : "bg-accent-soft text-accent-text shadow-[inset_0_0_0_0.5px_rgba(104,103,137,0.28)]"}`}
        >
          {source === "mcp" && (
            <svg
              aria-hidden
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            >
              <path d="M6 2v4m4-4v4M4 6h8v2a4 4 0 0 1-8 0zM8 12v2" />
            </svg>
          )}
          /{label}
        </span>
      ) : kind === "agent" ? (
        <span className="inline-flex items-center gap-1 rounded-[5px] bg-accent-soft px-1.5 py-[1px] text-[13px] font-medium text-accent-text shadow-[inset_0_0_0_0.5px_rgba(104,103,137,0.28)]">
          <AgentIcon agentId={providerId ?? label} size="12" />@{label}
        </span>
      ) : (
        <span
          title={path || label}
          className="inline-flex items-center gap-1 rounded-[5px] bg-status-run px-1.5 py-[1px] font-mono text-[12px] font-medium text-status-run-fg shadow-[inset_0_0_0_0.5px_rgba(120,151,152,0.28)]"
        >
          <svg
            aria-hidden
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          >
            <path d="M3 1.5h6l4 4v9H3z M9 2v4h4" />
          </svg>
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

function setText(editor: Editor, text: string) {
  editor
    .chain()
    .setContent({
      type: "doc",
      content: text.split(/\r?\n/).map((line) => ({
        type: "paragraph",
        content: line ? [{ type: "text", text: line }] : [],
      })),
    })
    .command(({ tr, commands }) =>
      commands.setTextSelection(tr.doc.content.size - 1),
    )
    .run()
}

export interface RichComposerHandle {
  getText(): string
  setText(text: string): void
  getSnapshot(): ReturnType<Editor["getJSON"]> | null
  restoreSnapshot(snapshot: ReturnType<Editor["getJSON"]> | null): void
  clear(): void
  focus(): void
  insertChip(attrs: ChipAttrs): void
  replaceQueryBeforeCaret(triggerChar: string, attrs?: ChipAttrs): void
  getTextBeforeCaret(): string
}

interface Props {
  ref: Ref<RichComposerHandle>
  placeholder: string
  onChange(text: string, before: string): void
  onKeyDown(event: KeyboardEvent): void
  onPaste(files: File[]): void
  onFilesChange(ids: Set<string>): void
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
        class:
          "max-h-[160px] min-h-[40px] w-full overflow-y-auto whitespace-pre-wrap text-[14px] leading-[1.5] text-ink-primary outline-none",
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
        doc.descendants((node) => {
          if (node.type.name === "mentionChip" && node.attrs.artifactId)
            ids.add(node.attrs.artifactId)
        })
        latest.current.onFilesChange(ids)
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
      getText: () => (editor ? serializeDoc(editor.state.doc) : ""),
      getTextBeforeCaret: () =>
        editor
          ? serializeDoc(editor.state.doc, editor.state.selection.from)
          : "",
      setText: (text) => {
        if (editor) setText(editor, text)
      },
      getSnapshot: () => (editor ? editor.getJSON() : null),
      restoreSnapshot: (snapshot) => {
        if (!editor || !snapshot) return
        editor.commands.setContent(snapshot, { emitUpdate: true })
        setEmpty(editor.isEmpty)
      },
      clear: () => {
        editor?.commands.clearContent(true)
        setEmpty(true)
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
