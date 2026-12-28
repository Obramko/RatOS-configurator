/* eslint-disable camelcase */
import { PassThrough } from 'stream';
import JSZip from 'jszip';
import { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeMoonrakerSocket } from '@/__tests__/server/fake-moonraker-socket';
import { loadEnvironment } from '@/server/helpers/utils';

// The files of the machine that runs the test don't belong in it.
vi.mock('glob', () => ({ glob: async () => [] }));
vi.mock('@/server/helpers/logger', () => {
	const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
	return { getLogger: () => logger };
});

import handler from '@/pages/api/debug-zip';

let moonraker: FakeMoonrakerSocket;

const getConsoleHistory = async () => {
	const res = Object.assign(new PassThrough(), { setHeader: () => {}, status: () => res }) as any;
	await handler(
		{ method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } } as NextApiRequest,
		res as NextApiResponse,
	);
	const chunks: Buffer[] = [];
	for await (const chunk of res) {
		chunks.push(chunk);
	}
	const zip = await JSZip.loadAsync(Buffer.concat(chunks));
	return JSON.parse(await zip.file('logs/console_history.json')!.async('string'));
};

beforeEach(async () => {
	loadEnvironment();
	moonraker = new FakeMoonrakerSocket();
	vi.stubEnv('KLIPPER_CONFIG_PATH', moonraker.configPath);
	await moonraker.listen();
});
afterEach(() => {
	vi.unstubAllEnvs();
	moonraker.remove();
});

it('contains the console history', async () => {
	const history = { gcode_store: [{ message: 'G28', time: 1.5, type: 'command' }] };
	moonraker.answers['server.gcode_store'] = { result: history };

	expect(await getConsoleHistory()).toEqual({ result: history });
	expect(moonraker.requests).toEqual([{ method: 'server.gcode_store', params: { count: 1000 } }]);
});

it('says why the console history is missing', async () => {
	moonraker.answers['server.gcode_store'] = { error: { code: 500, message: 'Store is broken' } };

	expect(await getConsoleHistory()).toEqual({ result: 'error', msg: 'Store is broken' });
});
