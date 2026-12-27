const css = `
[data-compat-surface], [data-compat-portal] {
  --dsw-alias-bg-base: var(--bg-canvas);
  --dsw-alias-bg-layer-1: var(--bg-surface);
  --dsw-alias-bg-layer-2: var(--bg-tray);
  --dsw-alias-bg-layer-3: var(--bg-elevated, var(--bg-surface));
  --dsw-alias-bg-module-platform: var(--bg-canvas);
  --dsw-alias-bg-overlay: var(--bg-backdrop);
  --dsw-alias-border-l1: var(--border-hairline);
  --dsw-alias-border-l2: var(--border-subtle, var(--border-hairline));
  --dsw-alias-border-l3: var(--border-strong);
  --dsw-alias-border-l4: var(--border-strong);
  --dsw-alias-brand-primary: var(--m-violet);
  --dsw-alias-button-primary-fill: var(--ink-primary);
  --dsw-alias-interactive-bg-hover: var(--bg-hover);
  --dsw-alias-link: var(--m-slate, var(--m-slate-blue));
  --dsw-alias-label-primary: var(--ink-primary);
  --dsw-alias-label-primary-foreground: var(--bg-surface);
  --dsw-alias-label-secondary: var(--ink-secondary);
  --dsw-alias-label-tertiary: var(--ink-muted);
  --dsw-alias-label-dimmed: var(--ink-faint, var(--ink-placeholder));
  --dsw-alias-settings-card-fill: var(--bg-surface);
  --dsw-alias-settings-card-stroke: var(--border-hairline);
  --dsw-alias-state-business-primary: var(--m-slate, var(--m-slate-blue));
  --dsw-alias-state-error-primary: var(--m-rose);
  --dsw-alias-state-success-primary: var(--m-moss);
  --dsw-alias-state-success-tertiary: color-mix(in srgb, var(--m-moss) 15%, transparent);
  --dsw-alias-state-warn-primary: var(--m-ochre, var(--m-terracotta));
  --dsw-alias-state-warn-tertiary: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 15%, transparent);
  --dsw-radius-sm: var(--r-sm);
  --dsw-radius-md: var(--r-md);
  --dsw-radius-lg: var(--r-lg);
  --dsw-radius-xl: var(--r-xl, var(--r-sheet));
  --dsw-shadow-lv1: var(--shadow-hairline);
}
`

export function mountTokens() {
  const style = document.createElement("style")
  style.dataset.dshCompatTokens = ""
  style.textContent = css
  document.head.append(style)
  return () => style.remove()
}
