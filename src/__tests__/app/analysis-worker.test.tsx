/** @vitest-environment jsdom */
import { useCallback } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMoonraker } from '@/__tests__/moonraker/fake-moonraker';

const { worker } = vi.hoisted(() => ({ worker: { commands: [] as { type: string; payload?: { url: string } }[] } }));

vi.mock('observable-webworker', () => ({
	runWorker: () => {},
	fromWorker: (_: unknown, input$: Subject<{ type: string }>) => {
		const output$ = new Subject<{ type: string }>();
		input$.subscribe((command) => {
			worker.commands.push(command);
			if (command.type === 'STOP') {
				output$.next({ type: 'STOPPED' });
			}
		});
		return output$;
	},
}));
// Neither the charts nor the hardware configuration matter here.
vi.mock('scichart', () => ({}));
vi.mock('@/app/analysis/chart-theme', () => ({ ChartTheme: class {} }));
vi.mock('recoil', () => ({ useRecoilValue: () => null }));
vi.mock('@/recoil/printer', () => ({ ControlboardState: null }));
vi.mock('@/hooks/useToolheadConfiguration', () => ({ useToolheads: () => [] }));
vi.mock('@/app/_helpers/logger', () => ({ getLogger: () => ({ error: vi.fn(), info: vi.fn() }) }));

import { useWorker } from '@/app/analysis/hooks';
import { setAcceptedLogin } from '@/moonraker/auth';

describe('the accelerometer stream', () => {
	let moonraker: FakeMoonraker;
	const onError = vi.fn();
	const start = () => {
		return renderHook(
			({ enabled }) => {
				const ignore = useCallback(() => {}, []);
				return useWorker(enabled, 'controlboard', ignore, ignore, useCallback(onError, []));
			},
			{ initialProps: { enabled: true } },
		);
	};
	const startUrls = () => worker.commands.filter((c) => c.type === 'START').map((c) => c.payload?.url);

	beforeEach(() => {
		worker.commands = [];
		onError.mockReset();
		moonraker = new FakeMoonraker();
		vi.stubGlobal('fetch', moonraker.fetch);
		setAcceptedLogin(null);
	});
	afterEach(cleanup);

	const logIn = () => {
		moonraker.loginRequired = true;
		setAcceptedLogin({ accessToken: moonraker.issueTokens().token, refreshToken: null });
	};

	it('connects without a token when no login is needed', async () => {
		start();

		await waitFor(() => expect(startUrls()).toEqual(['ws://localhost:7125/klippysocket']));
		expect(moonraker.requests).toEqual([]);
	});

	it('gets a new one-shot token for every start', async () => {
		logIn();
		const { rerender } = start();
		await waitFor(() => expect(startUrls()).toEqual(['ws://localhost:7125/klippysocket?token=ONESHOT']));

		rerender({ enabled: false });
		rerender({ enabled: true });

		await waitFor(() => expect(startUrls()).toHaveLength(2));
		expect(moonraker.requests).toHaveLength(2);
	});

	it('does not start when it was stopped before the token arrived', async () => {
		logIn();
		const { rerender } = start();
		rerender({ enabled: false });

		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

		expect(startUrls()).toEqual([]);
	});

	it('reports when it gets no access', async () => {
		logIn();
		moonraker.intercept = () => moonraker.refuse();
		start();

		await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
		expect(startUrls()).toEqual([]);
	});
});
