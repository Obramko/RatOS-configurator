/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { toast } = vi.hoisted(() => ({ toast: { error: vi.fn() } }));
vi.mock('sonner', () => ({ toast }));

import { apiFetch, downloadFile } from '@/moonraker/api-fetch';
import { setAcceptedLogin } from '@/moonraker/auth';

const API = '/configure/api/trpc/version';
const login = (accessToken: string) => ({ accessToken, refreshToken: null });
/** Not checked by anybody here, it only has to look like it expires later. */
const token = (name: string) => `${name}.${window.btoa(JSON.stringify({ exp: Date.now() / 1000 + 3600 }))}.${name}`;

describe("requests to the configurator's own API", () => {
	let accepted: string | null;
	let requests: (string | null)[];
	let answer: () => Response;

	beforeEach(() => {
		vi.useFakeTimers();
		setAcceptedLogin(null);
		accepted = null;
		requests = [];
		answer = () => new Response('answer');
		vi.stubGlobal('fetch', async (_: string, init?: RequestInit) => {
			if (init?.signal?.aborted) {
				throw new DOMException('Aborted', 'AbortError');
			}
			const authorization = new Headers(init?.headers).get('Authorization');
			requests.push(authorization);
			return accepted == null || authorization === `Bearer ${accepted}`
				? answer()
				: new Response(null, { status: 401 });
		});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('are unchanged when no login is needed', async () => {
		expect(await (await apiFetch(API)).text()).toBe('answer');
		expect(requests).toEqual([null]);
	});

	it('send the login that Moonraker accepted', async () => {
		accepted = token('a');
		setAcceptedLogin(login(accepted));

		expect((await apiFetch(API)).status).toBe(200);
		expect(requests).toEqual([`Bearer ${accepted}`]);
	});

	it('wait for a login when they are refused', async () => {
		accepted = token('a');
		const response = apiFetch(API);
		await vi.advanceTimersByTimeAsync(100);
		expect(requests).toEqual([null]);

		setAcceptedLogin(login(accepted));

		expect((await response).status).toBe(200);
		expect(requests).toEqual([null, `Bearer ${accepted}`]);
	});

	it('are repeated at once if a login was accepted while they were on their way', async () => {
		accepted = token('a');
		const response = apiFetch(API);
		setAcceptedLogin(login(accepted));

		await vi.advanceTimersByTimeAsync(0);

		expect((await response).status).toBe(200);
	});

	it('are repeated after a while in case the login was switched off', async () => {
		accepted = token('a');
		const response = apiFetch(API);
		await vi.advanceTimersByTimeAsync(100);
		accepted = null;

		await vi.advanceTimersByTimeAsync(10_000);

		expect((await response).status).toBe(200);
	});

	it('stop waiting when they are aborted', async () => {
		accepted = token('a');
		const abort = new AbortController();
		const response = apiFetch(API, { signal: abort.signal });
		const result = expect(response).rejects.toThrow();
		await vi.advanceTimersByTimeAsync(100);

		abort.abort();

		await result;
		expect(requests).toEqual([null]);
	});

	describe('downloads', () => {
		let saved: { name: string; href: string }[];

		beforeEach(() => {
			saved = [];
			vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
				saved.push({ name: this.download, href: this.href });
			});
			URL.createObjectURL = () => 'blob:zip';
			URL.revokeObjectURL = vi.fn();
			toast.error.mockReset();
			window.location.hash = '';
		});

		it('are left to the browser when no login is needed', async () => {
			// jsdom only follows links within the page.
			await downloadFile('#zip');

			expect(window.location.hash).toBe('#zip');
			expect(requests).toEqual([]);
		});

		it('are fetched with the login and saved', async () => {
			accepted = token('a');
			setAcceptedLogin(login(accepted));
			answer = () =>
				new Response('zip', { headers: { 'Content-Disposition': 'attachment; filename=ratos-debug.zip' } });

			await downloadFile('/configure/api/debug-zip');

			expect(saved).toEqual([{ name: 'ratos-debug.zip', href: 'blob:zip' }]);
		});

		it('say so when they fail', async () => {
			accepted = token('a');
			setAcceptedLogin(login(accepted));
			answer = () => Response.json({ result: 'error', data: { message: 'No firmware' } });

			await downloadFile('/configure/api/download-firmware');

			expect(saved).toEqual([]);
			expect(toast.error).toHaveBeenCalledWith('Download failed', { description: 'No firmware' });
		});
	});
});
