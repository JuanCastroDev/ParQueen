import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { pickReportEvidence, reportEvidenceHash } from './reportEvidence';

const server = createRequire(import.meta.url)('../functions/submitReport.js');

const thread = Array.from({ length: 20 }, (_, i) => ({ id: `m${String(i).padStart(2, '0')}`, senderId: 'a', text: `t${i}`, timestamp: new Date(1000 + i) }));

describe('report evidence preview matches the server', () => {
    it.each([[['m00']], [['m19']], [['m05', 'm06']], [['m02', 'm06', 'm10', 'm14', 'm18']], [[]]])('selection %j', async (selected) => {
        const stamp = (m: (typeof thread)[number]) => ({ ...m, timestamp: { toMillis: () => m.timestamp.getTime() } });
        const neighbours = new Map(selected.map(id => {
            const at = thread.findIndex(m => m.id === id);
            return [id, { before: thread[at - 1] ? stamp(thread[at - 1]) : null, after: thread[at + 1] ? stamp(thread[at + 1]) : null }];
        }));
        const expected = server.pickEvidence(thread.filter(m => selected.includes(m.id)).map(stamp), neighbours);
        const actual = pickReportEvidence(thread, selected);
        expect(actual.map(m => [m.id, m.selected])).toEqual(expected.map((m: any) => [m.id, m.selected]));
        expect(actual.length).toBeLessThanOrEqual(10);
        expect(await reportEvidenceHash(actual)).toBe(server.evidenceHash(expected));
    });
});
