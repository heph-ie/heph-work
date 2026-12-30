export interface GitLogEntry {
  sha: string
  parents: string[]
  authorName: string
  authorEmail: string
  authoredAt: string
  subject: string
}

// tformat terminates each record with NUL under -z. Keep empty fields,
// especially the root commit's parent list and empty commit subjects.
export const gitLogFormat = "tformat:%H%x00%P%x00%an%x00%ae%x00%aI%x00%s"
export const gitObjectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export function parseGitLog(output: string): GitLogEntry[] {
  const fields = output.split("\0")
  if (fields.pop() !== "" || fields.length % 6 !== 0)
    throw new Error("Incomplete Git log record")
  const entries: GitLogEntry[] = []
  for (let i = 0; i < fields.length; i += 6) {
    const [sha, parentList, authorName, authorEmail, authoredAt, subject] =
      fields.slice(i, i + 6)
    const parents = parentList ? parentList.split(" ") : []
    if (!gitObjectId.test(sha) || parents.some((id) => !gitObjectId.test(id)))
      throw new Error("Invalid Git log object ID")
    entries.push({ sha, parents, authorName, authorEmail, authoredAt, subject })
  }
  return entries
}
