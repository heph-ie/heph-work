import { existsSync, statSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { runGit } from "@heph/node-kit"
import type { GitCredentialMatch } from "@heph/plugin-sdk/host"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GitTransportService } from "./git-transport.js"

let cwd: string
const canary = "op-secret-canary-7838"
const url = "https://forge.test:8443/team/project.git"
const matched: GitCredentialMatch = {
  kind: "matched",
  lease: {
    accountId: "account",
    username: "owner",
    readSecret: async () => canary,
  },
}
const options = { remote: "origin", operation: "fetch" } as const
const args = ["fetch", "--", "origin"]
const git = (...args: string[]) => runGit(cwd, args)
const service = (match: GitCredentialMatch) =>
  new GitTransportService({ resolve: async () => match })

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "git-transport-"))
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1")
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(cwd, "no-config"))
  await git("init", "-q", "-b", "main")
  await git("remote", "add", "origin", url)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(cwd, { recursive: true, force: true })
})

it.each([
  "ACCOUNT_AMBIGUOUS",
  "ACCOUNT_MISSING",
  "SECRET_UNAVAILABLE",
  "AUTH_INVALID",
] as const)(
  "propagates %s without attempting an anonymous retry",
  async (code) => {
    await expect(
      service({ kind: "error", code }).run(cwd, args, options),
    ).rejects.toMatchObject({ code })
  },
)

it("resolves pushurl and fetch independently and binds account, operation and path", async () => {
  await git(
    "remote",
    "set-url",
    "--push",
    "origin",
    "https://push.test/team/push.git",
  )
  const resolve = vi.fn(
    async () => ({ kind: "error", code: "ACCOUNT_MISSING" }) as const,
  )
  const transport = new GitTransportService({ resolve })
  for (const operation of ["fetch", "pull", "push"] as const) {
    await expect(
      transport.run(cwd, [operation, "--", "origin"], {
        operation,
        remote: "origin",
        accountId: "explicit",
      }),
    ).rejects.toMatchObject({ code: "ACCOUNT_MISSING" })
    expect(resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation,
        accountId: "explicit",
        protocol: "https",
        host: operation === "push" ? "push.test" : "forge.test",
        port: operation === "push" ? undefined : 8443,
        path: operation === "push" ? "team/push.git" : "team/project.git",
      }),
    )
  }
})

it("fails closed on missing secrets, conflicting headers, embedded credentials and rewritten destinations", async () => {
  const lease = {
    ...matched.lease,
    readSecret: async () => {
      throw new Error(canary)
    },
  }
  await expect(
    service({ kind: "matched", lease }).run(cwd, args, options),
  ).rejects.toThrow(/^SECRET_UNAVAILABLE$/)
  await git("config", "http.extraHeader", "Authorization: Basic conflicting")
  const transport = service(matched)
  await expect(transport.run(cwd, args, options)).rejects.toMatchObject({
    code: "AUTH_INVALID",
  })
  await git(
    "remote",
    "set-url",
    "origin",
    "https://user:embedded@forge.test/a.git",
  )
  await expect(transport.run(cwd, args, options)).rejects.toMatchObject({
    code: "INVALID_REMOTE",
  })
  await git(
    "config",
    "url.https://other.test/.insteadOf",
    "https://forge.test:8443/",
  )
  await expect(
    transport.run(cwd, ["clone", "--", url, "copy"], {
      operation: "clone",
      url,
    }),
  ).rejects.toMatchObject({ code: "REMOTE_REWRITTEN" })
})

it("requires an explicit separator even when the remote matches the verb", async () => {
  await git("remote", "add", "fetch", url)
  const resolve = vi.fn(async () => matched)
  await expect(
    new GitTransportService({ resolve }).run(cwd, ["fetch", "origin"], {
      ...options,
      remote: "fetch",
    }),
  ).rejects.toMatchObject({ code: "INVALID_REMOTE" })
  expect(resolve).not.toHaveBeenCalled()
})

it("absorbs a late provider rejection after abort", async () => {
  const controller = new AbortController()
  const pending = Promise.withResolvers<GitCredentialMatch>()
  const transport = new GitTransportService({
    resolve: () => {
      controller.abort()
      return pending.promise
    },
  })
  await expect(
    transport.run(cwd, args, { ...options, signal: controller.signal }),
  ).rejects.toMatchObject({ code: "CANCELLED" })
  pending.reject(new Error("late failure"))
  await new Promise((resolve) => setImmediate(resolve))
})

it("aborts a delayed provider and never reads a late lease", async () => {
  const { promise, resolve } = Promise.withResolvers<GitCredentialMatch>()
  const readSecret = vi.fn(async () => canary)
  const transport = new GitTransportService({ resolve: () => promise })
  await expect(
    transport.run(cwd, args, { ...options, timeoutMs: 150 }),
  ).rejects.toMatchObject({ code: "TIMEOUT" })
  resolve({ kind: "matched", lease: { ...matched.lease, readSecret } })
  await Promise.resolve()
  expect(readSecret).not.toHaveBeenCalled()
})

it("reports divergent ff-only pull on local repositories without invoking providers", async () => {
  vi.stubEnv("GIT_AUTHOR_NAME", "Tester")
  vi.stubEnv("GIT_AUTHOR_EMAIL", "test@example.invalid")
  vi.stubEnv("GIT_COMMITTER_NAME", "Tester")
  vi.stubEnv("GIT_COMMITTER_EMAIL", "test@example.invalid")
  await git("commit", "--allow-empty", "-m", "base")
  const copy = join(cwd, "copy")
  const resolve = vi.fn(async () => ({ kind: "none" }) as const)
  const transport = new GitTransportService({ resolve })
  await transport.run(cwd, ["clone", "--", cwd, copy], {
    operation: "clone",
    url: cwd,
  })
  await git("commit", "--allow-empty", "-m", "upstream")
  await runGit(copy, ["commit", "--allow-empty", "-m", "downstream"])
  await expect(
    transport.run(copy, ["pull", "--ff-only", "--", "origin", "main"], {
      operation: "pull",
      remote: "origin",
    }),
  ).rejects.toMatchObject({ code: "NON_FAST_FORWARD" })
  expect(resolve).not.toHaveBeenCalled()
})

describe.skipIf(process.platform === "win32")(
  "private process-scoped Git helper",
  () => {
    // Delegate all local plumbing to Git. Replace only the network command
    // with real Git credential protocol calls to keep the test offline.
    async function intercept(script: string) {
      await writeFile(
        join(cwd, "git"),
        `#!/bin/bash
set -eu
PATH="$HEPH_TEST_GIT_PATH"
export PATH
case "$1" in
  config|remote|ls-remote) exec git "$@" ;;
esac
${script}
`,
        { mode: 0o700 },
      )
      vi.stubEnv("HEPH_TEST_GIT_PATH", process.env.PATH)
      vi.stubEnv("PATH", cwd + delimiter + process.env.PATH)
    }

    it("preserves system authentication when no account matches", async () => {
      await intercept(`test "$1" = fetch
test -z "\${HEPH_GIT_OPERATION:-}"
test -z "\${HEPH_GIT_SOCKET:-}"
echo remote-output`)
      expect(await service({ kind: "none" }).run(cwd, args, options)).toEqual({
        stdout: "",
        stderr: "",
      })
    })

    it("ignores store and erase, gives only one credential to the exact endpoint, suppresses output and removes the socket", async () => {
      await git(
        "config",
        "http.https://forge.test:8443/.followRedirects",
        "true",
      )
      await intercept(
        `test "$GIT_TERMINAL_PROMPT" = 0
test -z "\${GIT_ASKPASS:-}"
echo "$HEPH_GIT_SOCKET" > endpoint
printf '%s\\n' "$@" > invocation
if env | grep -q '${canary}'; then exit 14; fi
opts=()
while [[ "$1" == "-c" ]]; do
  opts+=("$1" "$2")
  shift 2
done
test "$(git "\${opts[@]}" config --get-urlmatch http.followRedirects "${url}")" = false
fill() {
  printf 'url=%s\\n\\n' "$1" | git "\${opts[@]}" credential fill 2>/dev/null
}
for action in approve reject; do
  printf 'url=%s\\nusername=owner\\npassword=unused\\n\\n' "${url}" | git "\${opts[@]}" credential "$action"
done
for bad in http://forge.test:8443/team/project.git https://forge.test/team/project.git https://other.test:8443/team/project.git https://forge.test:8443/team/other.git; do
  if fill "$bad"; then exit 11; fi
done
if HEPH_GIT_OPERATION=invalid fill "${url}"; then exit 12; fi
value=$(fill "${url}")
echo "$value" | grep -q '^username=owner$'
echo "$value" | grep -q '^password=${canary}$'
if fill "${url}"; then exit 13; fi
echo "$value"
echo "$value" >&2
`,
      )
      expect(await service(matched).run(cwd, args, options)).toEqual({
        stdout: "",
        stderr: "",
      })
      const invocation = await readFile(join(cwd, "invocation"), "utf8")
      expect(invocation).not.toContain(canary)
      expect(invocation).toContain("credential.helper=!")
      expect(invocation).toContain("credential.useHttpPath=true")
      expect(invocation).toContain("http.followRedirects=false")
      expect(await readFile(join(cwd, ".git/config"), "utf8")).not.toContain(
        canary,
      )
      const path = (await readFile(join(cwd, "endpoint"), "utf8")).trim()
      expect(existsSync(dirname(path))).toBe(false)
    })

    it("does not reflect remote diagnostics or retry on server rejection", async () => {
      await intercept(`echo attempt >> attempts
echo ${canary}
echo "fatal: Authentication failed ${canary}" >&2
exit 128`)
      const error = await service(matched)
        .run(cwd, args, options)
        .catch((e) => e)
      expect(error).toMatchObject({ code: "AUTH_INVALID" })
      expect(String(error) + JSON.stringify(error)).not.toContain(canary)
      expect(await readFile(join(cwd, "attempts"), "utf8")).toBe("attempt\n")
    })
    it.each(["TIMEOUT", "CANCELLED"])(
      "tears down a live socket on %s",
      async (code) => {
        await intercept(`echo "$HEPH_GIT_SOCKET" > endpoint
exec sleep 20`)
        const ctrl = new AbortController()
        const running = service(matched).run(cwd, args, {
          ...options,
          signal: ctrl.signal,
          timeoutMs: code === "TIMEOUT" ? 1200 : 5000,
        })
        const check = expect(running).rejects.toMatchObject({ code })
        await vi.waitFor(
          () => expect(existsSync(join(cwd, "endpoint"))).toBe(true),
          { timeout: 2500 },
        )
        const endpoint = (await readFile(join(cwd, "endpoint"), "utf8")).trim()
        expect(existsSync(endpoint)).toBe(true)
        expect(statSync(dirname(endpoint)).mode & 0o777).toBe(0o700)
        if (code === "CANCELLED") ctrl.abort()
        await check
        expect(existsSync(dirname(endpoint))).toBe(false)
      },
    )
  },
)
