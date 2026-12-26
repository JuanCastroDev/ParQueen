import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const project = readFileSync(path.resolve(__dirname, '../ios/App/App.xcodeproj/project.pbxproj'), 'utf8');

/** ParQueen 1.0 is designed for iPhone. It still runs on iPad in compatibility mode; Apple does not allow blocking that. */
describe('iOS device family', () => {
    it('builds every configuration for iPhone only', () => {
        expect(project.match(/TARGETED_DEVICE_FAMILY = [^;]+;/g)).toEqual([
            'TARGETED_DEVICE_FAMILY = "1";',
            'TARGETED_DEVICE_FAMILY = "1";',
        ]);
    });
});
