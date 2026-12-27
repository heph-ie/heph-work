export function settingsNamespace(name: string): string {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)) {
    throw new TypeError(`Invalid settings namespace: ${name}`)
  }
  return name
}

interface SettingsContext<T> {
  inject(
    keys: string[],
    callback: (ctx: {
      settings: {
        register(
          namespace: string,
          schema: unknown,
          options: { base: T },
        ): {
          get(): T
          watch(listener: () => void): void
        }
      }
      effect(setup: () => () => void): void
    }) => void,
  ): void
}

export function installSettingsSection<T>(
  ctx: SettingsContext<T>,
  options: {
    namespace: string
    schema: unknown
    base: T
    onChange?: (value: T) => void
  },
) {
  const { namespace, schema, base, onChange } = options
  let value = base
  ctx.inject(["settings"], (scoped) => {
    if (!scoped.settings.register) return
    const scope = scoped.settings.register(
      settingsNamespace(namespace),
      schema,
      { base },
    )
    const apply = (next: T) => {
      value = next
      onChange?.(value)
    }
    apply(scope.get())
    scope.watch(() => apply(scope.get()))
    scoped.effect(() => () => apply(base))
  })
  return () => value
}
