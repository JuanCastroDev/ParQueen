import { PIN_PATH, PIN_VIEWBOX, PIN_VIEWBOX_WIDTH, parqueenMarkSvg, pinHeightForWidth } from './parqueenMark';

export const NYC_CENTER: [number, number] = [-73.9712, 40.7831];

type CameraTarget = { getCenter(): { lng: number; lat: number }; jumpTo(options: { center: [number, number] }): unknown };

/**
 * The map opens on NYC_CENTER when no fix arrives in time. Move it to the driver's first fix, unless
 * something (a pan, a search, the saved spot) has already taken the camera elsewhere.
 */
export const centreOnFirstFix = (map: CameraTarget, location: [number, number]): void => {
    const { lng, lat } = map.getCenter();
    if (Math.abs(lng - NYC_CENTER[0]) < 1e-6 && Math.abs(lat - NYC_CENTER[1]) < 1e-6) map.jumpTo({ center: location });
};

const deg2rad = (deg: number) => deg * (Math.PI / 180);

export const getDistance = (lat1: number, lon1: number, lat2: number, lon2: number) => {
    const R = 6371;
    const dLat = deg2rad(lat2 - lat1);
    const dLon = deg2rad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(deg2rad(lat1)) * Math.cos(deg2rad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
};

export const formatTimeLeft = (ms: number): string => {
    if (ms <= 0) {
        return "Expired";
    }
    const totalMinutes = Math.floor(ms / 60000);
    if (totalMinutes < 1) {
        return "< 1 minute";
    }
    if (totalMinutes < 60) {
        return `${totalMinutes} minutes`;
    }
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (minutes === 0) {
        return `${hours} hour${hours === 1 ? "" : "s"}`;
    }
    return `${hours} hour${hours === 1 ? "" : "s"} and ${minutes} minute${minutes === 1 ? "" : "s"}`;
};

/** Default rendered pin width in px. Height is width * 46 / 40; the mark lives in pin units so it scales with it. */
export const PIN_SIZE = 38;
export interface PinSizeOptions { size?: number }
export interface SingleMarkerOptions extends PinSizeOptions {
    /** The viewer holds this Ping: check badge, white outline, no ring, never dimmed by age. */
    reserved?: boolean;
}
/** Unselected "available now" pins fade once the report is this old. */
export const PIN_AGING_MS = 15 * 60 * 1000;
/** Badge pill height at the default size; never below BADGE_MIN_HEIGHT so the count stays legible. */
const BADGE_HEIGHT_AT_DEFAULT = 19; // px at the original 46px pin; scaled from there
const BADGE_REFERENCE_PIN = 46;
const BADGE_MIN_HEIGHT = 15;
const BADGE_MIN_FONT = 9;
/**
 * Bottom-left corner of the stack badge, in pin units. Measured on the rendered 38px marker in Chromium
 * (alpha mask of the white mark vs the badge's pixels, border and shadow included): this corner keeps
 * >= 2 CSS px between the badge and the mark, while the pill still overlaps the head's upper-right edge.
 * The badge is anchored by this corner and grows right/up, so wider labels ("99+") move away from the
 * mark instead of spreading back over it (as the old centre-on-45deg-ray placement did).
 */
export const BADGE_ANCHOR_UNITS = { left: 30, bottom: 9.5 } as const;

/** Badge geometry (px) for a pin of the given width. Exported for tests. */
export const stackBadgeGeometry = (size: number, label: string) => {
    const u = size / PIN_VIEWBOX_WIDTH;
    const height = Math.max(BADGE_MIN_HEIGHT, Math.round(BADGE_HEIGHT_AT_DEFAULT * size / BADGE_REFERENCE_PIN));
    const font = Math.max(BADGE_MIN_FONT, Math.round((label.length >= 3 ? 9 : 10) * size / BADGE_REFERENCE_PIN));
    const left = +(BADGE_ANCHOR_UNITS.left * u).toFixed(2);
    const bottom = +(BADGE_ANCHOR_UNITS.bottom * u).toFixed(2);
    return { height, font, left, bottom, top: +(bottom - height).toFixed(2) };
};

/** Invisible tap target (px). The visual pin is under 44px, so taps get a 48x48 square centred on the pin head. */
export const HIT_AREA_SIZE = 48;

/**
 * Transparent, absolutely positioned hit area. It is positioned against the marker root, which
 * mapbox-gl.css already makes position:absolute (.mapboxgl-marker), so it never changes the root's
 * layout box or the bottom-centre anchor. Centred on the head circle (20, 19 in pin units) because
 * that is where people aim; at 38px it spans the whole head and reaches within ~1.6px of the tip.
 * Taps bubble to the root, where StreetParkingView attaches its click listener.
 */
export const markerHitAreaHtml = (size: number): string => {
    const u = size / PIN_VIEWBOX_WIDTH;
    const left = +(20 * u - HIT_AREA_SIZE / 2).toFixed(2);
    const top = +(19 * u - HIT_AREA_SIZE / 2).toFixed(2);
    return `<div data-marker-hit-area="true" aria-hidden="true" style="position:absolute;left:${left}px;top:${top}px;width:${HIT_AREA_SIZE}px;height:${HIT_AREA_SIZE}px;background:transparent;pointer-events:auto;z-index:3;"></div>`;
};

const applyMarkerRootStyle = (el: HTMLElement) => {
    // No inline position: mapbox-gl.css gives .mapboxgl-marker position:absolute; top:0; left:0.
    // An inline 'relative' overrode it, so each marker after the first was offset by the
    // in-flow height of the markers before it instead of sitting on its coordinate.
    el.style.display = 'flex';
    el.style.alignItems = 'center';
    el.style.justifyContent = 'center';
    el.style.cursor = 'pointer';
    el.style.zIndex = '10';
    el.style.overflow = 'visible';
};

/**
 * Foreground pin (body + ParQueen mark) shared by single and stack markers, so both render
 * the exact same geometry in the exact same box. The tip sits on the bottom edge of the
 * viewBox, so anchor: 'bottom' lands it on the coordinate.
 */
export const buildPinForegroundSvg = (color: string, extraStyle = ''): string =>
    `<svg data-pin-fg="true" viewBox="${PIN_VIEWBOX}" xmlns="http://www.w3.org/2000/svg" style="display:block;width:100%;height:100%;overflow:visible;filter:drop-shadow(0px 3px 6px rgba(0,0,0,0.45));${extraStyle}">` +
    `<path data-pin-body="true" d="${PIN_PATH}" fill="${color}" stroke="rgba(255,255,255,0.25)" stroke-width="0.5"/>` +
    `${parqueenMarkSvg()}</svg>`;

/**
 * Status badge in the corner the stack count already uses, so status never depends on blue vs yellow alone:
 * bolt = available now, clock = upcoming, check = reserved for the viewer. Look: pingMarkers.css.
 */
const STATUS_GLYPH = {
    now: '<svg width="10" height="10" viewBox="0 0 24 24" fill="#fff" stroke="#fff" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>',
    upcoming: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    reserved: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
} as const;

export const createMarkerElement = (scheduled = false, reportedMs = 0, options: SingleMarkerOptions = {}) => {
    const el = document.createElement('div');
    applyMarkerRootStyle(el);
    el.dataset.scheduled = String(scheduled);
    const reserved = options.reserved === true;
    if (reserved) el.dataset.reserved = 'true';
    const status = reserved ? 'reserved' : scheduled ? 'upcoming' : 'now';

    const color = scheduled ? '#eab308' : '#1e75ff';
    // Leaving Now and Leaving Later share one silhouette, mark and size; only the colour differs.
    const size = options.size ?? PIN_SIZE;
    const height = pinHeightForWidth(size);
    const now = Date.now();
    const ageMs = reportedMs ? now - reportedMs : 0;
    const isAging = !reserved && ageMs > PIN_AGING_MS;
    const isFresh = reportedMs && reportedMs <= now && ageMs >= 0 && ageMs < 5000;
    const opacity = isAging ? '0.55' : '1';

    // One quiet ring, only on an available pin. It lives outside the sized pin wrapper so it never affects offsetHeight.
    const pulseRing = !scheduled && !reserved ? `
        <div class="map-pin-pulse" style="width:${size}px;height:${size}px;border:1.5px solid ${color};animation-delay:${isFresh ? '3s' : '0s'};position:absolute;top:40%;left:50%;"></div>
    ` : '';

    el.innerHTML = `
        ${pulseRing}
        <div data-pin-box="true" style="width:${size}px;height:${height}px;flex-shrink:0;opacity:${opacity};pointer-events:none;position:relative;">
          ${buildPinForegroundSvg(color)}
          <div data-pin-status="${status}">${STATUS_GLYPH[status]}</div>
        </div>
        ${markerHitAreaHtml(size)}
    `;
    return el;
};

/** Badge label for a stack: the exact count up to 99, then "99+". The real count is kept on data-stack-count. */
export const formatStackCount = (count: number): string => (count > 99 ? '99+' : String(count));

export const createStackMarkerElement = (count: number, hasAvailableNow: boolean, options: PinSizeOptions = {}): HTMLElement => {
    const el = document.createElement('div');
    applyMarkerRootStyle(el);
    el.dataset.stackCount = String(count);

    const color = hasAvailableNow ? '#1e75ff' : '#eab308';
    const badgeFill = hasAvailableNow ? '#0a4fa0' : '#92400e';
    const size = options.size ?? PIN_SIZE;
    const height = pinHeightForWidth(size);
    const countLabel = formatStackCount(count);
    const badge = stackBadgeGeometry(size, countLabel);
    const badgeFont = badge.font;
    // Badge is pinned by its bottom-left corner just outside the mark (BADGE_ANCHOR_UNITS) and grows outward.
    const badgeLeft = badge.left;
    const badgeTop = badge.top;
    const bh = badge.height;

    // Same box and same foreground as the single pin. The back pins and the badge are absolutely
    // positioned overlays inside the pin box (position:relative here, never on the root), so they
    // don't change the layout box or the bottom-centre anchor; the badge may overhang the top-right.
    el.innerHTML = `
        <div data-pin-box="true" style="width:${size}px;height:${height}px;flex-shrink:0;opacity:1;pointer-events:none;position:relative;overflow:visible;">
          <svg data-stack-decoration="true" aria-hidden="true" viewBox="${PIN_VIEWBOX}" xmlns="http://www.w3.org/2000/svg" style="position:absolute;inset:0;width:100%;height:100%;overflow:visible;z-index:0;">
            <path transform="translate(0,-2.6)" d="${PIN_PATH}" fill="${color}" opacity="0.30"/>
            <path transform="translate(0,-1.3)" d="${PIN_PATH}" fill="${color}" opacity="0.55"/>
          </svg>
          ${buildPinForegroundSvg(color, 'position:relative;z-index:1;')}
          <div data-stack-badge="true" style="position:absolute;z-index:2;left:${badgeLeft}px;top:${badgeTop}px;pointer-events:auto;box-sizing:border-box;min-width:${bh}px;height:${bh}px;padding:0 ${bh >= 19 ? 4 : 3}px;border-radius:${bh / 2}px;background:${badgeFill};border:1.5px solid rgba(255,255,255,0.85);color:#fff;font:900 ${badgeFont}px/${bh - 3}px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;text-align:center;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,0.35);">${countLabel}</div>
        </div>
        ${markerHitAreaHtml(size)}
    `;
    return el;
};

export { clearRoute, drawRoute } from './routing';
