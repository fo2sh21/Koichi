export interface Theme {
  text: string;
  muted: string;
  accent: string;
  user: string;
  assistant: string;
  tool: string;
  success: string;
  warning: string;
  error: string;
  border: string;
  borderFocus: string;
  surface: string;
  autoBannerBg: string;
  autoBannerFg: string;
  selectionFg: string;
  markdownFg: string;
}

export const DARK_THEME: Theme = {
  text: "#e4e4e7",
  muted: "#71717a",
  accent: "#38bdf8",
  user: "#22d3ee",
  assistant: "#4ade80",
  tool: "#facc15",
  success: "#4ade80",
  warning: "#f59e0b",
  error: "#f87171",
  border: "#3f3f46",
  borderFocus: "#38bdf8",
  surface: "#18181b",
  autoBannerBg: "#451a03",
  autoBannerFg: "#fbbf24",
  selectionFg: "#38bdf8",
  markdownFg: "#e4e4e7",
};

export const LIGHT_THEME: Theme = {
  text: "#18181b",
  muted: "#71717a",
  accent: "#0284c7",
  user: "#0891b2",
  assistant: "#16a34a",
  tool: "#ca8a04",
  success: "#16a34a",
  warning: "#d97706",
  error: "#dc2626",
  border: "#d4d4d8",
  borderFocus: "#0284c7",
  surface: "#f4f4f5",
  autoBannerBg: "#fef3c7",
  autoBannerFg: "#92400e",
  selectionFg: "#0284c7",
  markdownFg: "#18181b",
};

export function resolveTheme(name?: string): Theme {
  return name?.trim().toLowerCase() === "light" ? LIGHT_THEME : DARK_THEME;
}
