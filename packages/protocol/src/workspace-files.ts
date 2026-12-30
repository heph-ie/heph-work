export type WorkspaceDirEntry = {
  name: string
  path: string
  kind: "dir" | "file"
}

export type WorkspaceFileContent =
  | {
      path: string
      size: number
      kind: "text"
      previewUrl?: string
      language: string
      content: string
      truncated: boolean
    }
  | {
      path: string
      size: number
      kind: "image"
      mimeType: string
      previewUrl: string
    }
  | {
      path: string
      size: number
      kind: "binary"
      mimeType: string
      previewUrl: string
    }
