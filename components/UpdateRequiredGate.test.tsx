import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({ required: false }));
vi.mock('../utils/appVersionGate', () => ({ isUpdateRequired: async () => gate.required }));
vi.mock('../hooks/useModalAccessibility', () => ({ useModalAccessibility: () => {} }));

import { UpdateRequiredGate } from './UpdateRequiredGate';

async function renderGate() {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(<UpdateRequiredGate><button>Delete account</button></UpdateRequiredGate>); });
    return renderer;
}

describe('UpdateRequiredGate', () => {
    it('takes the place of the app, with no way past, when this build is too old', async () => {
        gate.required = true;
        const renderer = await renderGate();
        const dialog = renderer.root.findByProps({ role: 'alertdialog' });
        expect(dialog.props['aria-modal']).toBe('true');
        expect(renderer.root.findByType('h1').children).toEqual(['Update ParQueen']);
        expect(renderer.root.findAllByType('button')).toEqual([]);
    });

    it('shows only the app otherwise', async () => {
        gate.required = false;
        expect((await renderGate()).toJSON()).toMatchObject({ type: 'button', children: ['Delete account'] });
    });
});
