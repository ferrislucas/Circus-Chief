/** Place a fixed element near its anchor, flipping and clamping to the viewport. */
export function placeNearAnchor(anchor, element, viewport, { prefer = 'below' } = {}) {
  const margin = 4;
  const above = anchor.top - element.height - margin;
  const below = anchor.bottom + margin;
  let top = prefer === 'above' ? above : below;
  if (prefer === 'above' && above < margin && below + element.height <= viewport.height - margin) top = below;
  if (prefer === 'below' && below + element.height >= viewport.height - margin && above > margin) top = above;
  top = Math.max(margin, Math.min(top, viewport.height - element.height - margin));
  const left = Math.max(margin, Math.min(anchor.left, viewport.width - element.width - margin));
  return { top: `${top}px`, left: `${left}px` };
}
