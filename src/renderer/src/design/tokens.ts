// Design tokens — single source of truth. Mirrors tokens.css for non-styled consumers (Pixi).
// Any change here must also update tokens.css.

export const colors = {
  cream: {
    50: 0xffffff,
    100: 0xf9fafb,
    200: 0xf3f4f6,
    300: 0xe5e7eb
  },
  paper: {
    100: 0xffffff,
    200: 0xf5f5f5
  },
  ink: {
    900: 0x1f2937,
    700: 0x4b5563,
    500: 0x636b78,
    300: 0x9ca3af,
    100: 0xe5e7eb
  },
  // the Nuria palette: lemon is the warning amber, coral the error red (mirrors tokens.css)
  accent: {
    coral: 0xdc2626,
    coralLight: 0xfee2e2,
    mint: 0x16a34a,
    mintLight: 0xdcfce7,
    sky: 0x0891b2,
    skyLight: 0xcffafe,
    lemon: 0xd97706,
    lemonLight: 0xfef3c7,
    lilac: 0x9333ea,
    lilacLight: 0xf3e8ff,
    peach: 0xea580c,
    peachLight: 0xffedd5
  },
  status: {
    idle: 0x9ca3af,
    thinking: 0x0891b2,
    working: 0xd97706,
    blocked: 0xdc2626,
    success: 0x16a34a,
    ghost: 0xd1d5db
  },
  world: {
    grassLight: 0xd4eab0,
    grassDark: 0xb5d589,
    woodLight: 0xe5c896,
    woodDark: 0xc9a66b,
    path: 0xe8d8b0,
    wall: 0x8b6f47
  }
} as const;

export const space = {
  0: 0, 1: 4, 2: 8, 3: 12, 4: 16, 5: 24, 6: 32, 7: 48, 8: 64
} as const;

export const type = {
  display: '"Inter Display", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Geeza Pro", "Noto Naskh Arabic", "Segoe UI Historic", sans-serif',
  ui: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Geeza Pro", "Noto Naskh Arabic", "Segoe UI Historic", sans-serif',
  mono: '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, "PingFang SC", "Microsoft YaHei", "Noto Sans Mono CJK SC", "Noto Sans CJK SC", "Geeza Pro", "Noto Naskh Arabic", "Segoe UI Historic", monospace'
} as const;

export const tileSize = 32; // px — the world is built from 32×32 tiles

export type AccentColorName =
  | 'coral' | 'mint' | 'sky' | 'lemon' | 'lilac' | 'peach';

export const accentByName: Record<AccentColorName, number> = {
  coral: colors.accent.coral,
  mint:  colors.accent.mint,
  sky:   colors.accent.sky,
  lemon: colors.accent.lemon,
  lilac: colors.accent.lilac,
  peach: colors.accent.peach
};

export const accentLightByName: Record<AccentColorName, number> = {
  coral: colors.accent.coralLight,
  mint:  colors.accent.mintLight,
  sky:   colors.accent.skyLight,
  lemon: colors.accent.lemonLight,
  lilac: colors.accent.lilacLight,
  peach: colors.accent.peachLight
};

// Convert 0xRRGGBB to "#RRGGBB"
export function hex(c: number): string {
  return '#' + c.toString(16).padStart(6, '0').toUpperCase();
}
