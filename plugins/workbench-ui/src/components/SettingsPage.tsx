import {
  type SettingsPageProps,
  SettingsPage as UiSettingsPage,
} from "@heph/ui"

// Reserve space above the scroll viewport for RightEdgeChrome.
export function SettingsPage({
  id,
  contentTestId,
  ...props
}: SettingsPageProps & { id: string; contentTestId?: string }) {
  return (
    <div
      data-testid={id}
      className="min-h-0 min-w-0 flex-1 pt-8 text-ui text-ink-primary"
    >
      <div data-testid={contentTestId} className="h-full min-h-0">
        <UiSettingsPage {...props} />
      </div>
    </div>
  )
}
