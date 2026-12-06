import { defaultAppearance, effectivePalette, mixColor, paletteTokens, type AppearanceSettings, type AppearanceTheme } from '../shared/appearance.js';

const FONT_FAMILIES = {
  system: '', sans: 'Arial, Helvetica, sans-serif',
  serif: 'Georgia, "Times New Roman", serif', mono: '"Cascadia Mono", Consolas, monospace',
  legible: '"CoS Atkinson Hyperlegible Next", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
};

const appearanceListeners = new Set<() => void>();
/** The theme and settings the listeners were last told about. */
let toldAppearance = '';

/** Canvas/terminal renderers must refresh after the CSS palette has been applied. */
export function onAppearanceChanged(listener: () => void): () => void {
  appearanceListeners.add(listener);
  return () => { appearanceListeners.delete(listener); };
}

function tokens(element: HTMLElement, values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) if (element.style.getPropertyValue(key) !== value) element.style.setProperty(key, value);
}

/** Applies CSS palette variables without importing `i18n`, so lightweight windows like `pet-overlay.html` stay minimal. */
export function applyAppearance(theme: AppearanceTheme, settings?: AppearanceSettings): void {
  const value = settings ?? defaultAppearance(), palette = effectivePalette(value, theme), root = document.documentElement;
  const high = value.highContrast === true;
  root.dataset.theme = theme;
  root.dataset.highContrast = String(high);
  // A translucent sidebar mixes two colors; high contrast keeps every surface on its own page.
  root.dataset.translucentSidebar = String(value.translucentSidebar && !high);
  tokens(root, paletteTokens(palette.background, palette.accent, palette.contrast, high));
  root.style.setProperty('--text-scale', String(value.fontSize / 14));
  root.style.setProperty('--line-spacing', String(value.lineSpacing / 100));
  if (value.font === 'system') root.style.removeProperty('--ui-font');
  else root.style.setProperty('--ui-font', FONT_FAMILIES[value.font]);
  root.style.setProperty('--sidebar-color', palette.sidebar);
  // Glass is composed inside the window: a colored backdrop and translucent layer.
  // No native transparent window, desktop capture, or platform permission is needed.
  const sidebarBackground = value.translucentSidebar && !high ? mixColor(palette.sidebar, palette.background, .13) : palette.sidebar;
  for (const element of document.querySelectorAll<HTMLElement>('.sidebar, .app-topbar, .appearance-preview-sidebar, .connection-popover')) {
    tokens(element, paletteTokens(sidebarBackground, palette.accent, palette.contrast, high));
  }
  // Every state push applies the appearance again. The listeners re-theme terminals, which makes
  // xterm measure every character again, so they hear only of a real change (idle CPU, 2026-10-27).
  const told = JSON.stringify([theme, value]);
  if (told === toldAppearance) return;
  toldAppearance = told;
  for (const listener of appearanceListeners) listener();
}
