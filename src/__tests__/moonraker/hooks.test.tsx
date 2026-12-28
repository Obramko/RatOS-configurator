/** @vitest-environment jsdom */
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMoonraker } from '@/__tests__/moonraker/fake-moonraker';
import { useMoonraker } from '@/moonraker/hooks';

vi.mock('@/app/_helpers/logger', () => ({
	getLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

describe('useMoonraker', () => {
	let moonraker: FakeMoonraker;

	beforeEach(() => {
		moonraker = new FakeMoonraker();
		vi.stubGlobal('fetch', moonraker.fetch);
		vi.stubGlobal('WebSocket', moonraker.createWebSocketClass());
		vi.spyOn(console, 'log').mockImplementation(() => {});
	});
	afterEach(cleanup);

	it('still connects when the database migration fails', async () => {
		moonraker.db = { Printer: 'v-core-4' };
		moonraker.intercept = () => moonraker.fail(500);
		const { result } = renderHook(() => useMoonraker());

		await waitFor(() => expect(result.current.status).toBe('connected'));

		expect(await result.current.getItem('RatOS', 'Printer' as '__recoil')).toBe('v-core-4');
	});
});
