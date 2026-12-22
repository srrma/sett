/**
 * Shared visual values. Screens read these instead of hard-coding sizes, so a
 * density change happens in one place.
 */
export const tokens = {
  space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
  radius: { sm: 4, md: 8, lg: 12 },
  breakpoints: { phone: 360, tablet: 768, desktop: 1280 },
} as const;
