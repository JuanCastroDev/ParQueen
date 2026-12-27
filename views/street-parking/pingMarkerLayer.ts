import mapboxgl from 'mapbox-gl';
import './pingMarkers.css';
import { placeLabels, type Box, type LabelRequest, type MarkerSpec } from './pingMarkerPlan';
import { createMarkerElement, createStackMarkerElement } from './utils';
import { timestampToMillis } from '../../utils/pingLifecycle';

/** Selected and reserved pins sit above the rest (which use z-index 10, over the location dot at 5). */
const Z_INDEX = { base: '10', reserved: '30', selected: '31' } as const;

/** Floating chrome a departure-time label must not run under. */
const CHROME_SELECTOR = [
    '.map-header-search-row', '.map-status-chip', '.map-empty-card', '.map-control-button',
    '.mobile-primary-nav-surface', '.mobile-primary-nav-ping-orbit', '.map-timer-chip', '.handoff-action-card',
].join(',');

const LABEL_ICON = {
    upcoming: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    reserved: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    selected: '',
} as const;

interface Entry {
    marker: mapboxgl.Marker;
    element: HTMLElement;
    spec: MarkerSpec;
    look: string;
    label: HTMLElement | null;
}

/** Everything that changes the pin artwork itself. Same look means the same DOM node is kept. */
const lookOf = (spec: MarkerSpec) => [
    spec.members.length > 1 ? `stack${spec.members.length}` : 'single', spec.scheduled, spec.reserved, spec.aging,
].join('|');

const boxOf = (element: Element): Box => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
};

export interface PingMarkerLayer {
    sync: (specs: MarkerSpec[]) => void;
    destroy: () => void;
}

/**
 * Draws Ping markers and keeps them in step with the plan by changing only what changed. Rebuilding every marker
 * on each clock tick and snapshot restarted every ring animation and threw away keyboard focus.
 */
export function createPingMarkerLayer(map: mapboxgl.Map, onOpen: (spec: MarkerSpec) => void): PingMarkerLayer {
    const entries = new Map<string, Entry>();
    let frame = 0;

    const arrangeLabels = () => {
        frame = 0;
        const labelled = [...entries].filter(([, entry]) => entry.label);
        if (labelled.length === 0) return;
        labelled.forEach(([, { label }]) => { label!.style.marginLeft = ''; });
        // Read every box first, then write: one layout pass however many Pings are on screen.
        const pins = [...entries].map(([id, { element }]) => ({ id, box: boxOf(element.querySelector('[data-pin-box]')!) }));
        const pinById = new Map(pins.map(pin => [pin.id, pin.box]));
        const requests: LabelRequest[] = labelled.map(([id, { label, spec }]) => ({
            id, kind: spec.label!.kind, priority: spec.label!.priority, box: boxOf(label!), pin: pinById.get(id)!,
        }));
        const container = map.getContainer();
        const root = container.closest('.sp-page') ?? document;
        const chrome = [...root.querySelectorAll(CHROME_SELECTOR)].map(boxOf).filter(box => box.right > box.left);
        for (const { id, visible, shiftX } of placeLabels(requests, pins, chrome, boxOf(container))) {
            const label = entries.get(id)!.label!;
            label.classList.toggle('is-hidden', !visible);
            // The label is centred with left:50%, so its margin moves it by exactly this much.
            label.style.marginLeft = shiftX ? `${shiftX}px` : '';
        }
    };
    // Two frames: Mapbox moves markers in its own animation frame after the event.
    const scheduleLabels = () => {
        if (frame) return;
        frame = requestAnimationFrame(() => { frame = requestAnimationFrame(arrangeLabels); });
    };

    const build = (spec: MarkerSpec): Entry => {
        const [lead] = spec.members;
        const element = spec.members.length > 1
            ? createStackMarkerElement(spec.members.length, !spec.scheduled)
            : createMarkerElement(spec.scheduled, timestampToMillis(lead.reportedAt), { reserved: spec.reserved });
        element.classList.add('ping-marker');
        element.tabIndex = 0;
        element.setAttribute('role', 'button');
        element.setAttribute('aria-label', spec.ariaLabel);
        const key = spec.key;
        const open = (event: Event) => {
            event.stopPropagation();
            const current = entries.get(key);
            if (current) onOpen(current.spec);
        };
        element.addEventListener('click', open);
        element.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            open(event);
        });
        const marker = new mapboxgl.Marker({ element, anchor: 'bottom' }).setLngLat(spec.lngLat).addTo(map);
        return { marker, element, spec, look: lookOf(spec), label: null };
    };

    const applyLabel = (entry: Entry, spec: MarkerSpec) => {
        const drawn = entry.label?.dataset;
        if (!spec.label) {
            entry.label?.remove();
            entry.label = null;
        } else if (!drawn || drawn.kind !== spec.label.kind || drawn.text !== spec.label.text) {
            entry.label?.remove();
            const label = document.createElement('span');
            label.className = `ping-marker-label is-${spec.label.kind}`;
            // The marker's accessible name already says this.
            label.setAttribute('aria-hidden', 'true');
            label.dataset.kind = spec.label.kind;
            label.dataset.text = spec.label.text;
            label.innerHTML = LABEL_ICON[spec.label.kind];
            const text = document.createElement('span');
            text.textContent = spec.label.text;
            label.appendChild(text);
            entry.element.appendChild(label);
            entry.label = label;
        }
    };

    const sync = (specs: MarkerSpec[]) => {
        const wanted = new Set(specs.map(spec => spec.key));
        for (const [key, entry] of entries) {
            if (wanted.has(key)) continue;
            entry.marker.remove();
            entries.delete(key);
        }
        for (const spec of specs) {
            let entry = entries.get(spec.key);
            if (entry && entry.look !== lookOf(spec)) {
                entry.marker.remove();
                entry = undefined;
            }
            if (!entry) {
                entry = build(spec);
                entries.set(spec.key, entry);
            } else if (entry.spec.lngLat[0] !== spec.lngLat[0] || entry.spec.lngLat[1] !== spec.lngLat[1]) {
                entry.marker.setLngLat(spec.lngLat);
            }
            entry.element.classList.toggle('is-selected', spec.selected);
            entry.element.style.zIndex = spec.selected ? Z_INDEX.selected : spec.reserved ? Z_INDEX.reserved : Z_INDEX.base;
            if (entry.spec.ariaLabel !== spec.ariaLabel) entry.element.setAttribute('aria-label', spec.ariaLabel);
            applyLabel(entry, spec);
            entry.spec = spec;
        }
        scheduleLabels();
    };

    map.on('moveend', scheduleLabels);
    map.on('zoomend', scheduleLabels);

    return {
        sync,
        destroy: () => {
            if (frame) cancelAnimationFrame(frame);
            map.off('moveend', scheduleLabels);
            map.off('zoomend', scheduleLabels);
            entries.forEach(({ marker }) => marker.remove());
            entries.clear();
        },
    };
}
