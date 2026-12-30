# Transient Git drafting

By default, drafts use the requested enabled ACP provider or the first enabled
provider with an installed binary. Heph reads agent overrides on each request
and skips runner-based installation channels. Each draft uses a disposable
empty working directory without project MCP servers or host tools. Heph
denies all ACP permission requests and selects readonly mode when offered.

To restrict drafting, configure verified launchers in the
active profile overlay at `<homeDir>/profiles/<profile>.cordis.patch.yml`
and restart the daemon. Use an absolute path to an ACP stdio executable
whose native tools and project integrations are disabled or sandboxed.
The launcher below represents a locally installed, restricted wrapper.

```yaml
plugins:
  "@core/acp-runtime":
    verifiedDraftingPresets:
      - presetId: draft
        channel: binary
        command: /opt/heph/bin/restricted-acp
        args: []
```

With a nonempty list, the first preset is the default. An explicit provider
ID must match a configured preset. Ordinary agent settings and RPC inputs cannot
change these launchers. An empty list restores automatic selection.

Verify the launcher independently. The ACP mode and permission API cannot
enforce restrictions on a CLI's own tools. For strict filesystem isolation,
use a sandboxed launcher that also restricts native tools. Use an ephemeral
or no-history option where available. Heph stores no conversation for drafts.
Provider-side retention depends on the launcher and service.
