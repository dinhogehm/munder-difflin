import { useMemo } from 'react';
import { blobatar } from 'blobatar';
import type { OfficeCharacterName } from '@/scene/office/castRoster';
import { PORTRAIT_H } from '@/scene/office/castRoster';

export interface SpritePortraitProps {
  character: OfficeCharacterName;
  /** Box height in units of the old portrait frame (28 px per unit), kept so
   *  every caller sizes the tile as before. */
  scale?: number;
  /** Fit the tile to a box `size` px tall. Omitted, `scale` decides. */
  size?: number;
  background?: string;
}

/** An agent's identity tile: a soft creature drawn by blobatar (MIT,
 *  dependency-free). The same character always gets the same creature, so an
 *  agent keeps its face across restarts. The markup is generated from a hash of
 *  the name — the name itself never lands in the SVG. */
export function SpritePortrait({
  character,
  scale = 2,
  size,
  background = 'transparent'
}: SpritePortraitProps) {
  const side = Math.max(12, Math.round(size ?? PORTRAIT_H * scale));
  const svg = useMemo(() => blobatar(String(character), { size: side, background: false }), [character, side]);

  return (
    <span
      aria-hidden="true"
      style={{
        display: 'inline-flex',
        width: side,
        height: side,
        flexShrink: 0,
        background,
        borderRadius: background === 'transparent' ? undefined : 'var(--cth-radius-md)'
      }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
