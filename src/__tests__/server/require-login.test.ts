/* eslint-disable camelcase */
import { mkdirSync, readdirSync } from 'fs';
import path from 'path';
import { NextApiHandler } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMoonrakerSocket } from '@/__tests__/server/fake-moonraker-socket';
import { loadEnvironment } from '@/server/helpers/utils';

vi.mock('@/server/helpers/logger', () => {
	const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
	return { getLogger: () => logger };
});

const LAN = '192.168.1.20';
const VALID = { authorization: 'Bearer valid' };
/** What nginx adds for a client on the network. The server sees nginx itself as the client. */
const throughNginx = (client = LAN) => ({ 'x-real-ip': client, 'x-forwarded-for': client });

describe("the login of the configurator's own API", () => {
	let moonraker: FakeMoonrakerSocket;
	let requireLogin: (handler: NextApiHandler) => NextApiHandler;
	let tokenChecks: string[];

	/** Resolves with the HTTP status. */
	const call = async (handler: NextApiHandler, headers: object = {}, remoteAddress = '127.0.0.1', req: object = {}) => {
		const res: any = { statusCode: 200, setHeader: () => res, end: () => res, json: () => res, send: () => res };
		res.status = (code: number) => {
			res.statusCode = code;
			return res;
		};
		await handler({ method: 'GET', query: {}, headers, socket: { remoteAddress }, ...req } as any, res);
		return res.statusCode as number;
	};
	const request = (headers?: object, remoteAddress?: string) =>
		call(
			requireLogin((_, res) => res.status(204).end()),
			headers,
			remoteAddress,
		);
	const setLoginRequired = (isRequired: boolean) => {
		moonraker.answers['access.info'] = { result: { login_required: isRequired, trusted: null } };
	};
	/** Loads the module anew, as a restart of the configurator does. */
	const restart = async () => {
		vi.resetModules();
		({ requireLogin } = await import('@/server/helpers/require-login'));
	};

	beforeEach(async () => {
		loadEnvironment();
		vi.useFakeTimers({ toFake: ['Date'] });
		moonraker = new FakeMoonrakerSocket();
		vi.stubEnv('KLIPPER_CONFIG_PATH', moonraker.configPath);
		vi.stubEnv('RATOS_DATA_DIR', path.join(moonraker.printerData, 'ratos'));
		mkdirSync(process.env.RATOS_DATA_DIR!);
		tokenChecks = [];
		vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
			if (moonraker.server == null) {
				throw new TypeError('fetch failed');
			}
			expect(url).toBe('http://localhost:7125/access/user');
			const token = new Headers(init.headers).get('Authorization') ?? '';
			tokenChecks.push(token);
			return new Response('{}', { status: token === VALID.authorization ? 200 : 401 });
		});
		await restart();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		moonraker.remove();
	});

	describe('when Moonraker needs no login', () => {
		it('lets everybody in, as before', async () => {
			setLoginRequired(false);
			await moonraker.listen();

			expect(await request(throughNginx())).toBe(204);
			expect(await request({}, LAN)).toBe(204);
			expect(tokenChecks).toEqual([]);
			expect(readdirSync(process.env.RATOS_DATA_DIR!)).toEqual([]);
		});

		it('lets everybody in when Moonraker is down', async () => {
			expect(await request(throughNginx())).toBe(204);
		});
	});

	describe('when Moonraker needs a login', () => {
		beforeEach(async () => {
			setLoginRequired(true);
			await moonraker.listen();
		});

		it('refuses a client without one', async () => {
			expect(await request(throughNginx())).toBe(401);
			expect(await request({}, LAN)).toBe(401);
			expect(tokenChecks).toEqual([]);
		});

		it('asks Moonraker about the token', async () => {
			expect(await request({ ...throughNginx(), ...VALID })).toBe(204);
			expect(await request({ ...throughNginx(), authorization: 'Bearer forged' })).toBe(401);
			expect(tokenChecks).toEqual(['Bearer valid', 'Bearer forged']);
		});

		it('passes on nothing but access tokens', async () => {
			expect(await request({ ...throughNginx(), authorization: 'Basic abc' })).toBe(401);
			expect(tokenChecks).toEqual([]);
		});

		it('trusts a valid token for 10 seconds, so that a logout takes effect', async () => {
			await request({ ...throughNginx(), ...VALID });
			await request({ ...throughNginx(), ...VALID });
			expect(tokenChecks).toHaveLength(1);

			vi.setSystemTime(Date.now() + 11_000);
			await request({ ...throughNginx(), ...VALID });
			expect(tokenChecks).toHaveLength(2);
			expect(moonraker.requests).toHaveLength(2);
		});

		it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])('lets in a program on the printer (%s)', async (address) => {
			expect(await request({}, address)).toBe(204);
			// Next.js adds this header if there is none.
			expect(await request({ 'x-forwarded-for': address }, address)).toBe(204);
		});

		it('takes nothing that came through a proxy for a program on the printer', async () => {
			expect(await request(throughNginx('127.0.0.1'))).toBe(401);
			expect(await request({ 'x-forwarded-for': LAN })).toBe(401);
			expect(await request({ 'x-forwarded-for': `127.0.0.1, ${LAN}` })).toBe(401);
		});

		it('does not believe headers about the address', async () => {
			expect(await request({ 'x-forwarded-for': '127.0.0.1' }, LAN)).toBe(401);
			expect(await request(throughNginx('127.0.0.1'), LAN)).toBe(401);
		});

		it('still needs one when Moonraker is down, also after a restart', async () => {
			await request(throughNginx());
			moonraker.server!.close();
			moonraker.server = null;
			vi.setSystemTime(Date.now() + 11_000);

			expect(await request(throughNginx())).toBe(401);
			expect(await request({ ...throughNginx(), ...VALID })).toBe(401);
			await restart();
			expect(await request(throughNginx())).toBe(401);
			expect(await request()).toBe(204);
		});

		it('forgets it when the login is switched off', async () => {
			await request(throughNginx());
			setLoginRequired(false);
			vi.setSystemTime(Date.now() + 11_000);

			expect(await request(throughNginx())).toBe(204);
			expect(readdirSync(process.env.RATOS_DATA_DIR!)).toEqual([]);
		});

		it.each([
			['trpc', () => import('@/pages/api/trpc/[trpc]')],
			['debug-zip', () => import('@/pages/api/debug-zip')],
			['download-firmware', () => import('@/pages/api/download-firmware')],
			['update-logs/download', () => import('@/pages/api/update-logs/download')],
			['update-logs/generate-test-data', () => import('@/pages/api/update-logs/generate-test-data')],
		])(
			'protects /api/%s',
			async (_, route) => {
				const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
				const handler = (await route()).default as NextApiHandler;

				expect(await call(handler, throughNginx(), undefined, { query: { trpc: 'kill' } })).toBe(401);
				expect(exit).not.toHaveBeenCalled();
			},
			60_000, // The first import of the whole API takes a while.
		);

		it.each([
			['printer-image', () => import('@/pages/api/printer-image')],
			['mcu-image', () => import('@/pages/api/mcu-image')],
			['dfu-image', () => import('@/pages/api/dfu-image')],
		])('leaves the pictures of /api/%s open', async (_, route) => {
			const handler = (await route()).default as NextApiHandler;

			expect(await call(handler, throughNginx())).not.toBe(401);
		});
	});
});
