import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMoonrakerSocket } from '@/__tests__/server/fake-moonraker-socket';

vi.mock('@/server/helpers/logger', () => {
	const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
	return { getLogger: () => logger };
});

import { mcuRouter } from '@/server/routers/mcu';

describe('the board version check', () => {
	let moonraker: FakeMoonrakerSocket;
	let marker: string;

	const check = () =>
		mcuRouter
			.createCaller({ boards: [] })
			.boardVersion({ boardPath: path.join(process.env.RATOS_CONFIGURATION_PATH!, 'boards', 'btt-octopus-11') + '/' });
	const services = () =>
		moonraker.requests.filter((r) => r.method.startsWith('machine.')).map((r) => [r.method, r.params]);

	beforeEach(async () => {
		moonraker = new FakeMoonrakerSocket();
		moonraker.answers = {
			'printer.objects.query': { result: { eventtime: 1.5, status: { print_stats: { state: 'standby' } } } },
			'machine.services.stop': { result: 'ok' },
			'machine.services.start': { result: 'ok' },
		};
		await moonraker.listen();
		// Stands in for the python of Klipper's environment, which would talk to the board.
		marker = path.join(moonraker.printerData, 'board-was-queried');
		const bin = path.join(moonraker.printerData, 'klippy-env', 'bin');
		mkdirSync(bin, { recursive: true });
		writeFileSync(path.join(bin, 'python'), `#!/bin/sh\ntouch ${marker}\necho "Version: v0.12.0-85-gd785b396"\n`);
		chmodSync(path.join(bin, 'python'), 0o755);
		vi.stubEnv('KLIPPER_CONFIG_PATH', moonraker.configPath);
		vi.stubEnv('KLIPPER_ENV', path.join(moonraker.printerData, 'klippy-env'));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		moonraker.remove();
	});

	it('stops Klipper, queries the board and starts Klipper again', async () => {
		expect(await check()).toBe('v0.12.0-85-gd785b396');

		expect(services()).toEqual([
			['machine.services.stop', { service: 'klipper' }],
			['machine.services.start', { service: 'klipper' }],
		]);
	});

	it('leaves the board alone when Klipper could not be stopped', async () => {
		moonraker.answers['machine.services.stop'] = { error: { code: 500, message: 'Failed to stop klipper' } };

		await expect(check()).rejects.toThrow('Failed to stop klipper');

		expect(existsSync(marker)).toBe(false);
	});

	it('does not interrupt a print', async () => {
		moonraker.answers['printer.objects.query'] = {
			result: { eventtime: 1.5, status: { print_stats: { state: 'printing' } } },
		};

		await expect(check()).rejects.toThrow('Printer is busy');

		expect(services()).toEqual([]);
	});
});
