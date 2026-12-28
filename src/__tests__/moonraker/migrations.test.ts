/** @vitest-environment jsdom */
/* eslint-disable camelcase */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMoonraker, FakeRequest } from '@/__tests__/moonraker/fake-moonraker';

const migrated = {
	__db_version: 2,
	Printer: 'v-core-4',
	PrinterSize: { x: 500, y: 500 },
	'camera-settings': { zoom: 1 },
};
const doubleEncoded = { Printer: '"caramba"', PrinterSize: '{"x":500,"y":500}' };

describe('moonraker database migrations', () => {
	let moonraker: FakeMoonraker;
	let migrateToLatest: () => Promise<void>;

	const isVersionRequest = (req: FakeRequest) => req.url.searchParams.get('key') === '__db_version';

	beforeEach(async () => {
		moonraker = new FakeMoonraker();
		vi.stubGlobal('fetch', moonraker.fetch);
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.resetModules();
		({ migrateToLatest } = await import('@/moonraker/migrations'));
	});

	it.each([401, 500, 502])('keeps the saved settings when the version cannot be read (HTTP %i)', async (status) => {
		moonraker.db = { ...migrated };
		moonraker.intercept = (req) => (isVersionRequest(req) ? moonraker.fail(status) : null);

		await expect(migrateToLatest()).rejects.toThrow();

		expect(moonraker.db).toEqual(migrated);
	});

	it('migrates a database without a version', async () => {
		moonraker.db = { ...doubleEncoded };

		await migrateToLatest();

		expect(moonraker.db).toEqual({ __db_version: 2, Printer: 'v-core-4', PrinterSize: { x: 500, y: 500 } });
	});

	it('marks an empty database as migrated', async () => {
		await migrateToLatest();

		expect(moonraker.db).toEqual({ __db_version: 2 });
	});

	it('does not mark the database as migrated when its contents cannot be read', async () => {
		moonraker.db = { ...doubleEncoded };
		moonraker.intercept = (req) => (req.url.search === '?namespace=RatOS' ? moonraker.refuse() : null);

		await expect(migrateToLatest()).rejects.toThrow();

		expect(moonraker.db).toEqual(doubleEncoded);
	});

	it.each([
		['is refused', (m: FakeMoonraker) => m.refuse()],
		[
			'fails',
			() => {
				throw new TypeError('Failed to fetch');
			},
		],
	])('does not delete a setting when writing it back %s', async (_, respond) => {
		moonraker.db = { ...doubleEncoded };
		moonraker.intercept = (req) => (req.method === 'POST' ? respond(moonraker) : null);

		await expect(migrateToLatest()).rejects.toThrow();

		expect(moonraker.db).toEqual(doubleEncoded);
	});
});
