import {
  isThemePalette,
  validateThemePalette,
  type ThemeMode,
  type ThemePalette,
} from '@/lib/theme';

/**
 * 介面偏好 as users/{uid}/settings/interface keeps them. The browser checks a stored document
 * with this before applying it, and the server checks an upload with it before storing it:
 * the old rules accepted any strings, so only here do palettes get the hex and contrast checks.
 * Imports nothing but the theme helpers, so both sides can use it.
 */

export const ACCOUNT_FONT_SIZES: readonly number[] = [14, 16, 18, 20, 22, 24];

const fontSizes = new Set(ACCOUNT_FONT_SIZES);
const modes = ['light', 'dark'] as const;

export interface AccountPreferences {
  mode: ThemeMode;
  customPalettes: Partial<Record<ThemeMode, ThemePalette>>;
  questionFontSize: number;
  optionFontSize: number;
}

function validFontSize(value: unknown): value is number {
  return typeof value === 'number' && fontSizes.has(value);
}

/**
 * The preferences in a stored document (or an upload), or null when any part is not valid: one
 * bad field rejects the whole document. Other fields, such as updatedAt and syncedAt, are
 * ignored, and so are palettes for modes this version does not have.
 */
export function parseCloudAccountPreferences(data: unknown): AccountPreferences | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const value = data as Record<string, unknown>;
  if (
    (value.mode !== 'light' && value.mode !== 'dark') ||
    !validFontSize(value.questionFontSize) ||
    !validFontSize(value.optionFontSize) ||
    !value.customPalettes ||
    typeof value.customPalettes !== 'object' ||
    Array.isArray(value.customPalettes)
  ) {
    return null;
  }

  const source = value.customPalettes as Record<string, unknown>;
  const customPalettes: Partial<Record<ThemeMode, ThemePalette>> = {};
  for (const mode of modes) {
    const palette = source[mode];
    if (palette === undefined) continue;
    if (!isThemePalette(palette) || !validateThemePalette(mode, palette).valid) {
      return null;
    }
    customPalettes[mode] = { ...palette };
  }

  return {
    mode: value.mode,
    customPalettes,
    questionFontSize: value.questionFontSize,
    optionFontSize: value.optionFontSize,
  };
}
