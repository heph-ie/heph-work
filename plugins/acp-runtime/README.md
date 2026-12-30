# Transient Git drafting

The daemon owner can enable drafting by adding a verified launcher to the
active profile overlay at `<homeDir>/profiles/<profile>.cordis.patch.yml`
and restarting the daemon. Use an absolute path to an ACP stdio executable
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

The first preset is the default. An explicit provider ID must match a
configured preset. Ordinary agent settings and RPC inputs cannot change
the command or arguments. No presets are trusted by default.

Verify the launcher independently. The ACP mode and permission API cannot
enforce restrictions on a CLI's own tools. The wrapper must run in the supplied
empty working directory, advertise a readonly ACP mode and disable access to
native tools. Use an ephemeral or no-history option where available. Heph
stores no conversation for drafts. Provider-side retention depends on the
launcher and service.
