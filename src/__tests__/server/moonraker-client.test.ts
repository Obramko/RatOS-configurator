import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Answer, FakeMoonrakerSocket } from '@/__tests__/server/fake-moonraker-socket';

vi.mock('@/server/helpers/logger', () => {
	const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
	return { getLogger: () => logger };
});

import { moonrakerRequest } from '@/server/helpers/moonraker-client';
import { klipperRestart, queryPrinterState, serviceRestart } from '@/server/helpers/klipper';

const printStats = (state: string) => ({ result: { eventtime: 1.5, status: { print_stats: { state } } } });
const unauthorized = { error: { code: -32602, message: 'Unauthorized' } };

describe("the server's requests to Moonraker", () => {
	let moonraker: FakeMoonrakerSocket;
	let httpAnswers: Record<string, Answer> | null;
	let httpUrls: string[];

	beforeEach(() => {
		moonraker = new FakeMoonrakerSocket();
		vi.stubEnv('KLIPPER_CONFIG_PATH', moonraker.configPath);
		httpUrls = [];
		httpAnswers = null;
		moonraker.answers = {
			'printer.objects.query': printStats('standby'),
			'printer.restart': { result: 'ok' },
			'machine.services.restart': { result: 'ok' },
		};
		vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
			httpUrls.push(url);
			if (httpAnswers == null) {
				throw new TypeError('fetch failed');
			}
			const { id, method, params } = JSON.parse(String(init.body));
			moonraker.requests.push({ method, params });
			return new Response(JSON.stringify({ jsonrpc: '2.0', id, ...httpAnswers[method] }));
		});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		moonraker.remove();
	});

	it('uses the Unix socket, which needs no login', async () => {
		await moonraker.listen();

		expect(await moonrakerRequest('machine.services.restart', { service: 'crowsnest' })).toBe('ok');

		expect(moonraker.requests).toEqual([{ method: 'machine.services.restart', params: { service: 'crowsnest' } }]);
		expect(httpUrls).toEqual([]);
	});

	it('finds its answer between notifications and in pieces', async () => {
		await moonraker.listen(({ id }) => [
			'{"jsonrpc":"2.0","method":"notify_proc_stat_update","params":[{}]}\x03{"jsonrpc":"2.0","id":',
			`${id},"result":"на`,
			'йшлося"}\x03',
		]);

		expect(await moonrakerRequest('server.info')).toBe('найшлося');
	});

	it('uses HTTP when there is no socket', async () => {
		httpAnswers = moonraker.answers;

		expect(await moonrakerRequest('printer.restart')).toBe('ok');

		expect(httpUrls).toEqual(['http://localhost:7125/server/jsonrpc']);
	});

	it("fails with Moonraker's message", async () => {
		moonraker.answers['printer.restart'] = { error: { code: 503, message: 'Klippy Host not connected' } };
		await moonraker.listen();

		await expect(moonrakerRequest('printer.restart')).rejects.toThrow('Klippy Host not connected');
		expect(httpUrls).toEqual([]);
	});

	it('fails when the connection is closed without an answer', async () => {
		await moonraker.listen(() => []);
		moonraker.server!.on('connection', (connection) => connection.once('data', () => connection.end()));

		await expect(moonrakerRequest('printer.restart')).rejects.toThrow('closed');
	});

	describe('queryPrinterState', () => {
		it('returns the state of the print', async () => {
			moonraker.answers['printer.objects.query'] = printStats('printing');
			await moonraker.listen();

			expect(await queryPrinterState()).toBe('printing');
			expect(moonraker.requests).toEqual([
				{ method: 'printer.objects.query', params: { objects: { print_stats: null } } },
			]);
		});

		it('is an error when Klipper is not connected', async () => {
			moonraker.answers['printer.objects.query'] = { error: { code: 503, message: 'Klippy Host not connected' } };
			await moonraker.listen();

			expect(await queryPrinterState()).toBe('error');
		});

		it('does not take a refusal for a printer in the error state, which would be safe to restart', async () => {
			httpAnswers = { 'printer.objects.query': unauthorized };

			await expect(queryPrinterState()).rejects.toThrow('Unauthorized');
		});
	});

	describe('restarts', () => {
		it('restarts the services and Klipper', async () => {
			await moonraker.listen();

			expect(await klipperRestart({ servicesToRestart: ['crowsnest'] })).toBe(true);

			expect(moonraker.requests.slice(1)).toEqual([
				{ method: 'machine.services.restart', params: { service: 'crowsnest' } },
				{ method: 'printer.restart', params: {} },
			]);
		});

		it('does not restart a printer that is printing', async () => {
			moonraker.answers['printer.objects.query'] = printStats('printing');
			await moonraker.listen();

			expect(await klipperRestart()).toBe(false);
			expect(moonraker.requests).toHaveLength(1);
		});

		it('does not report success when Moonraker refuses', async () => {
			httpAnswers = {
				'printer.objects.query': unauthorized,
				'printer.restart': unauthorized,
				'machine.services.restart': unauthorized,
			};

			expect(await klipperRestart()).toBe(false);
			expect(await klipperRestart({ force: true })).toBe(false);
			expect(await serviceRestart('crowsnest')).toBe(false);
		});
	});
});
