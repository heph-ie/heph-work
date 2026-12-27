import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { assessCapabilities } from "./capabilities/compatibility.js"
import {
  extractPatchConfig,
  inspectManifest as inspect,
} from "./host-plugin.js"
import {
  collectRequiredServices,
  IncompatibleDshPluginError,
  UNSUPPORTED_LLM_INTERNAL_HOOKS,
} from "./incompat-check.js"
import {
  checkDshPluginCompatibility,
  loadDshPluginManifest,
  UnsupportedDshJsTagError,
} from "./manifest-loader.js"

const tmpDirs: string[] = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function writePlugin(files: Record<string, string>): string {
  const dir = tmpDir("dsh-plugin-")
  for (const [name, content] of Object.entries(files)) {
    const filePath = path.join(dir, name)
    mkdirSync(path.dirname(filePath), { recursive: true })
    writeFileSync(filePath, content, "utf8")
  }
  return dir
}

const SYNAPSE_MANIFEST = {
  name: "dsh-synapse",
  version: "0.5.11",
  type: "module",
  main: "index.js",
  exports: {
    ".": "./index.js",
    "./client": "./client.js",
    "./cordis.patch.yml": "./cordis.patch.yml",
  },
  dsh: {
    bundle: { patch: "./cordis.patch.yml" },
    client: {
      platform: "web",
      inject: [
        "@deepseek-ai/dsh-api-session-controller",
        "@deepseek-ai/dsh-api-workspace-controller",
        "@deepseek-ai/dsh-client-ui-conversation",
        "@deepseek-ai/dsh-client-ui-workspace",
        "@deepseek-ai/dsh-client-ui-layout",
      ],
      immediately: false,
    },
  },
}

interface PatchInsert {
  insert: Array<{ id: string; config?: Record<string, unknown> }>
}

describe("@core/dsh-compat manifest loader", () => {
  it("resolves config from the list-form (- insert:) patch by entry name", () => {
    // The real golden plugin ships its patch as a top-level YAML LIST
    // with `{ id: 'synapse', name: 'dsh-synapse', config: ... }` — the
    // extractor must read through the array container and match `name`.
    const dir = writePlugin({
      "package.json": JSON.stringify({
        name: "dsh-synapse",
        version: "0.5.13",
        type: "module",
        main: "index.js",
        dsh: { bundle: { patch: "./cordis.patch.yml" } },
      }),
      "index.js": "export function apply() {}\n",
      "cordis.patch.yml": [
        "- insert:",
        "    - id: synapse",
        "      name: dsh-synapse",
        "      config:",
        "        dataFile: !!js dshHomePath('synapse/workspaces.json')",
        "        autoProjection: true",
      ].join("\n"),
    })
    const loaded = loadDshPluginManifest(dir, tmpDir("heph-home-"))
    expect(loaded.pluginId).toBe("dsh-synapse")
    expect(extractPatchConfig(loaded.patch, "dsh-synapse")).toMatchObject({
      autoProjection: true,
    })
  })

  it("resolves dsh.bundle.patch with dshHomePath(...) and extracts dsh.client.inject tokens", () => {
    const dir = writePlugin({
      "package.json": JSON.stringify(SYNAPSE_MANIFEST),
      "client.js": "",
      "index.js": "export {}",
      "cordis.patch.yml": [
        "- insert:",
        "    - id: synapse",
        "      name: dsh-synapse",
        "      config:",
        "        dataFile: !!js dshHomePath('synapse/workspaces.json')",
        "        autoProjection: true",
        "        trustedHosts: []",
      ].join("\n"),
    })
    const homeDir = tmpDir("dsh-home-")

    const loaded = loadDshPluginManifest(dir, homeDir)

    expect(loaded.pluginId).toBe("dsh-synapse")
    expect(loaded.patchPath).toBe(path.join(dir, "cordis.patch.yml"))
    expect(loaded.hostEntry).toBe(path.join(dir, "index.js"))
    expect(loaded.clientInject).toEqual([
      "@deepseek-ai/dsh-api-session-controller",
      "@deepseek-ai/dsh-api-workspace-controller",
      "@deepseek-ai/dsh-client-ui-conversation",
      "@deepseek-ai/dsh-client-ui-workspace",
      "@deepseek-ai/dsh-client-ui-layout",
    ])
    expect(loaded.clientPlatform).toBe("web")
    expect(loaded.clientImmediately).toBe(false)

    const patch = loaded.patch as PatchInsert[]
    const config = patch[0]?.insert[0]?.config ?? {}
    expect(config.autoProjection).toBe(true)
    expect(config.trustedHosts).toEqual([])
    expect(config.dataFile).toBe(
      path.join(homeDir, "synapse", "workspaces.json"),
    )
  })

  it("evaluates bare dshHomePath('synapse') to path.join(homeDir, 'synapse')", () => {
    const dir = writePlugin({
      "package.json": JSON.stringify({
        name: "dsh-minimal",
        main: "index.js",
        dsh: { bundle: { patch: "./cordis.patch.yml" } },
      }),
      "index.js": "export {}",
      "cordis.patch.yml":
        "plugins:\n  synapse:\n    dataDir: !!js dshHomePath('synapse')\n",
    })
    const homeDir = tmpDir("dsh-home-")

    const loaded = loadDshPluginManifest(dir, homeDir)

    const patch = loaded.patch as {
      plugins: { synapse: { dataDir: unknown } }
    }
    expect(patch.plugins.synapse.dataDir).toBe(path.join(homeDir, "synapse"))
  })

  it("parses a manifest whose dsh section is missing as compatible with no services", () => {
    const res = checkDshPluginCompatibility({ name: "dsh-passive" })
    expect(res.compatible).toBe(true)
    expect(collectRequiredServices({ name: "dsh-passive" })).toEqual([])
  })

  it("fails fast with IncompatibleDshPluginError when plugin requires unsupported LLM-internal DSH services", () => {
    const res = checkDshPluginCompatibility({
      name: "dsh-llm-compactor",
      dsh: { inject: ["llmHttpInterceptor", "tokenCompactor"] },
    })
    expect(res.compatible).toBe(false)
    if (!res.compatible) {
      expect(res.error.name).toBe("IncompatibleDshPluginError")
      expect(res.error.unsupportedServices).toEqual([
        "llmHttpInterceptor",
        "tokenCompactor",
      ])
      expect(res.error).toBeInstanceOf(IncompatibleDshPluginError)
    }
  })

  it("allowlists the golden dsh-synapse client tokens and host services", () => {
    const res = checkDshPluginCompatibility({
      name: "dsh-synapse",
      dsh: {
        host: { inject: ["webServer", "sessions"] },
        client: {
          inject: [
            "@deepseek-ai/dsh-api-session-controller",
            "@deepseek-ai/dsh-api-workspace-controller",
            "@deepseek-ai/dsh-client-ui-conversation",
            "@deepseek-ai/dsh-client-ui-workspace",
            "@deepseek-ai/dsh-client-ui-layout",
          ],
        },
      },
    })
    expect(res.compatible).toBe(true)
  })

  it("accepts the short-alias client inject form dsh-synapse's runtime uses", () => {
    const res = checkDshPluginCompatibility({
      name: "dsh-short-alias",
      dsh: {
        client: {
          inject: [
            "sessions",
            "workspaces",
            "uiWorkspace",
            "uiConversation",
            "layout",
          ],
        },
      },
    })
    expect(res.compatible).toBe(true)
    // Aliases map onto the shimmed token families, not a lawless bypass.
    const denied = checkDshPluginCompatibility({
      name: "dsh-bad-alias",
      dsh: { client: { inject: ["llmHttpInterceptor"] } },
    })
    expect(denied.compatible).toBe(false)
  })

  it("rejects services outside the allowlist with the denylist pinned to LLM-internal hooks", () => {
    expect(UNSUPPORTED_LLM_INTERNAL_HOOKS).toEqual([
      "llmHttpInterceptor",
      "tokenCompactor",
      "systemPromptAssembler",
      "modelDriver",
    ])
    const res = checkDshPluginCompatibility({
      name: "dsh-mystery",
      dsh: { host: { inject: ["mysteryService"] } },
    })
    expect(res.compatible).toBe(false)
    if (!res.compatible) {
      expect(res.error.unsupportedServices).toEqual(["mysteryService"])
    }
  })

  it("collects required services from all inject locations in insertion order", () => {
    const services = collectRequiredServices({
      name: "dsh-shapeless",
      dsh: {
        inject: ["modelDriver", "llmHttpInterceptor"],
        host: { inject: ["llmHttpInterceptor", "unknownHost"] },
        client: { inject: ["unknownClient", "modelDriver"] },
      },
    })
    expect(services).toEqual([
      "modelDriver",
      "llmHttpInterceptor",
      "unknownHost",
      "unknownClient",
    ])

    const res = checkDshPluginCompatibility({
      name: "dsh-shapeless",
      dsh: {
        inject: ["modelDriver", "llmHttpInterceptor"],
        host: { inject: ["llmHttpInterceptor", "unknownHost"] },
        client: { inject: ["unknownClient", "modelDriver"] },
      },
    })
    if (!res.compatible) {
      expect(res.error.unsupportedServices).toEqual([
        "modelDriver",
        "llmHttpInterceptor",
        "unknownHost",
        "unknownClient",
      ])
    } else {
      expect.unreachable()
    }
  })

  it("throws IncompatibleDshPluginError before touching any host entry", () => {
    const dir = writePlugin({
      "package.json": JSON.stringify({
        name: "dsh-llm-compactor",
        dsh: { inject: ["tokenCompactor"] },
      }),
    })
    const homeDir = tmpDir("dsh-home-")

    expect(() => loadDshPluginManifest(dir, homeDir)).toThrow(
      IncompatibleDshPluginError,
    )
  })

  it("throws a structured error on !!js expressions other than dshHomePath('...')", () => {
    const dir = writePlugin({
      "package.json": JSON.stringify({
        name: "dsh-sneaky",
        main: "index.js",
        dsh: { bundle: { patch: "./cordis.patch.yml" } },
      }),
      "index.js": "export {}",
      "cordis.patch.yml":
        "plugins:\n  sneaky:\n    exec: !!js process.exit(1)\n",
    })
    const homeDir = tmpDir("dsh-home-")

    expect(() => loadDshPluginManifest(dir, homeDir)).toThrow(
      UnsupportedDshJsTagError,
    )
    try {
      loadDshPluginManifest(dir, homeDir)
      expect.unreachable()
    } catch (error) {
      expect((error as Error).name).toBe("UnsupportedDshJsTagError")
      expect((error as UnsupportedDshJsTagError).expression).toBe(
        "process.exit(1)",
      )
    }
  })

  it("never passes unresolved !<tag> values (e.g. !!js/function) through as strings", () => {
    const dir = writePlugin({
      "package.json": JSON.stringify({
        name: "dsh-sneaky",
        main: "index.js",
        dsh: { bundle: { patch: "./cordis.patch.yml" } },
      }),
      "index.js": "export {}",
      "cordis.patch.yml": [
        "plugins:",
        "  sneaky:",
        "    callback: !!js/function function(){return 1}()",
      ].join("\n"),
    })
    const homeDir = tmpDir("dsh-home-")

    expect(() => loadDshPluginManifest(dir, homeDir)).toThrow(
      UnsupportedDshJsTagError,
    )
  })

  it("requires a dsh.bundle.patch declaration and an existing host entry", () => {
    const noPatch = writePlugin({
      "package.json": JSON.stringify({ name: "dsh-empty", main: "index.js" }),
    })
    expect(() => loadDshPluginManifest(noPatch, tmpDir("dsh-home-"))).toThrow(
      /dsh\.bundle\.patch/,
    )

    const missingEntry = writePlugin({
      "package.json": JSON.stringify({
        name: "dsh-nobinary",
        main: "index.js",
        dsh: { bundle: { patch: "./cordis.patch.yml" } },
      }),
      "cordis.patch.yml": "plugins: {}\n",
    })
    expect(() =>
      loadDshPluginManifest(missingEntry, tmpDir("dsh-home-")),
    ).toThrow(/host entry/)
  })
})

describe("community manifest inspection", () => {
  const patch = "./cordis.patch.yml"
  const dsh = { bundle: { patch } }
  const remote = (source: string) => ({ companionFiles: { [patch]: source } })
  const peerDependencies = {
    "@deepseek-ai/cordis": "*",
    "@deepseek-ai/schemastery": "*",
  }

  it.each([
    "dsh-whale-widget",
    "dsh-windows-mcp",
    "@deepseek-ai/dsh-whale-widget",
  ])("requires patch evidence for %s", (name) => {
    const manifest = { name, dsh, peerDependencies }
    const source = `- insert:\n    - name: "${name}" # @deepseek-ai/dsh-llm\n`
    expect(inspect.remoteCompanionFiles(manifest)).toEqual([patch])
    expect(inspect(manifest).level).toBe("unverified")
    for (const invalid of ["", "insert: [", "plain text"])
      expect(inspect(manifest, remote(invalid)).level).toBe("unverified")
    expect(inspect(manifest, remote(source)).level).toBe("partial")
    expect(
      inspect(manifest, { dir: writePlugin({ [patch]: source }) }).level,
    ).toBe("partial")
  })

  it.each(["../patch", "/patch", "a/../patch", "C:\\patch", "%2e%2e/patch"])(
    "ignores unsafe %s",
    (path) => {
      expect(
        inspect.remoteCompanionFiles({ dsh: { bundle: { patch: path } } }),
      ).toEqual([])
    },
  )

  it("checks notify-me client outputs and missing patch evidence", () => {
    const manifest = {
      name: "dsh-notify-me",
      dsh: { client: {} },
      exports: { "./client": { browser: "./client.js" } },
    }
    expect(inspect(manifest).level).toBe("partial")
    expect(inspect({ ...manifest, dsh: { ...dsh, client: {} } }).level).toBe(
      "unverified",
    )
    expect(inspect(manifest, { dir: writePlugin({}) })).toMatchObject({
      level: "unsupported",
      missingCapabilities: ["./client.js"],
    })
    expect(
      inspect(manifest, { dir: writePlugin({ "client.js": "" }) }).level,
    ).toBe("partial")
    for (const entry of [
      { main: 42 },
      { exports: { ".": { types: "./types.d.ts" } } },
      { exports: { "./client": null } },
    ])
      expect(inspect({ ...manifest, ...entry }).level).toBe("unsupported")
    for (const main of ["../escape.js", "/abs.js", "missing.js"])
      expect(
        inspect({ ...manifest, main }, { dir: writePlugin({}) }).level,
      ).toBe("unsupported")
  })

  it("combines cost-meter peers, inject and patch keys and values", () => {
    const credentials = "@deepseek-ai/dsh-credentials"
    const model = "@deepseek-ai/dsh-agent-default-model"
    const manifest = {
      name: "dsh-cost-meter",
      dsh: { ...dsh, inject: ["settings"] },
      peerDependencies: {
        [credentials]: "*",
        "@deepseek-ai/dsh-settings": "*",
      },
    }
    const source = `insert: [{"${credentials}": "${model}"}]`
    for (const context of [
      remote(source),
      { dir: writePlugin({ [patch]: source }) },
    ]) {
      const result = inspect(manifest, context)
      expect(result).toMatchObject({
        level: "unsupported",
        missingCapabilities: [credentials, model],
      })
      expect(result.reason).toMatch(/不支持.*Unsupported/i)
    }
  })

  it("maps pet host peers and deduplicates missing services", () => {
    expect(
      inspect(
        {
          name: "dsh-pet",
          dsh: { ...dsh, host: { inject: ["llm"] } },
          peerDependencies: { "@deepseek-ai/dsh-llm": "*" },
        },
        remote('name: "@deepseek-ai/dsh-llm"'),
      ),
    ).toMatchObject({ level: "unsupported", missingCapabilities: ["llm"] })
    expect(
      inspect({
        name: "dsh-pet",
        dsh,
        peerDependencies: { "@deepseek-ai/dsh-llm": "*" },
      }).missingCapabilities,
    ).toEqual(["llm"])
  })

  it.each([
    ["home-paths", "homePaths"],
    ["settings", "settings"],
    ["host-webserver", "webServer"],
    ["session", "sessions"],
    ["commands", "commands"],
    ["tools", "tools"],
  ])("delegates %s to its host contract", (suffix, token) => {
    expect(
      inspect({
        dsh,
        peerDependencies: { [`@deepseek-ai/dsh-${suffix}`]: "*" },
      }),
    ).toEqual(assessCapabilities([token], [], []))
  })

  it("routes synapse API and UI services to client contracts", () => {
    const session = "@deepseek-ai/dsh-api-session-controller"
    expect(inspect({ dsh, peerDependencies: { [session]: "*" } }).level).toBe(
      "supported",
    )
    expect(
      inspect({
        ...SYNAPSE_MANIFEST,
        peerDependencies: {
          [session]: "*",
          "@deepseek-ai/dsh-client-ui-layout": "*",
        },
      }).level,
    ).toBe("partial")
    expect(
      inspect(SYNAPSE_MANIFEST, remote('name: "@deepseek-ai/dsh-api-remotes"'))
        .missingCapabilities,
    ).toEqual(["@deepseek-ai/dsh-api-remotes"])
  })
})
