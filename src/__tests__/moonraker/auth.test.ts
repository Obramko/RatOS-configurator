/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMoonraker, makeToken } from '@/__tests__/moonraker/fake-moonraker';

// What Fluidd uses: the md5 of the address of its Moonraker instance.
const LOCALHOST = '86a9106ae65537651a8e456835b316ab';
const LOCALHOST_7125 = 'afcde2e4268eaf3da26d1fb3ff3b0199';
const OTHER_PRINTER = '2b80f5a4fb59770b2bd76ee2a7799b39';

const saveInFluidd = (hash: string, accessToken: string, refreshToken: string) => {
	localStorage.setItem(`user-token-${hash}`, accessToken);
	localStorage.setItem(`refresh-token-${hash}`, refreshToken);
};

describe('moonraker logins', () => {
	let moonraker: FakeMoonraker;
	let auth: typeof import('@/moonraker/auth');

	/** The access tokens the page would try, best one first. */
	const usableTokens = async () => {
		const tokens = await Promise.all(auth.getLogins().map(auth.getAccessToken));
		return tokens.filter((token) => token != null);
	};

	beforeEach(async () => {
		localStorage.clear();
		sessionStorage.clear();
		moonraker = new FakeMoonraker();
		moonraker.loginRequired = true;
		vi.stubGlobal('fetch', moonraker.fetch);
		vi.resetModules();
		auth = await import('@/moonraker/auth');
	});

	it('finds nothing when nobody logged in', async () => {
		expect(await usableTokens()).toEqual([]);
	});

	it.each([
		['the address of the page', LOCALHOST],
		["Moonraker's own port", LOCALHOST_7125],
	])("finds Fluidd's login for %s", async (_, hash) => {
		saveInFluidd(hash, makeToken('access', 3600, 'fluidd'), 'refresh');

		expect(await usableTokens()).toEqual([localStorage.getItem(`user-token-${hash}`)]);
		expect(moonraker.requests).toEqual([]);
	});

	it('prefers the active Fluidd instance', async () => {
		localStorage.setItem(
			'appInstances',
			JSON.stringify([
				{ name: 'a', apiUrl: 'http://localhost', active: false },
				{ name: 'b', apiUrl: 'http://localhost:7125', active: true },
			]),
		);
		saveInFluidd(LOCALHOST, makeToken('access', 3600), 'refresh');
		saveInFluidd(LOCALHOST_7125, makeToken('access', 3600), 'refresh');

		expect((await usableTokens())[0]).toBe(localStorage.getItem(`user-token-${LOCALHOST_7125}`));
	});

	it("never uses the login of another printer in Fluidd's list", async () => {
		localStorage.setItem(
			'appInstances',
			JSON.stringify([{ name: 'other', apiUrl: 'http://other-printer', active: true }]),
		);
		saveInFluidd(OTHER_PRINTER, makeToken('access', 3600), 'refresh');

		expect(await usableTokens()).toEqual([]);
	});

	it.each(['not json', 'null', '{}', '[null, {"apiUrl": "::"}, {}]'])(
		"copes with a Fluidd instance list it can't read: %s",
		async (instances) => {
			localStorage.setItem('appInstances', instances);
			saveInFluidd(LOCALHOST, makeToken('access', 3600), 'refresh');

			expect(await usableTokens()).toHaveLength(1);
		},
	);

	it.each(['expired', 'broken'])('refreshes an access token that is %s, without touching Fluidd', async (state) => {
		const { refresh_token: refreshToken } = moonraker.issueTokens();
		saveInFluidd(LOCALHOST, state === 'expired' ? makeToken('access', -10) : 'broken', refreshToken);
		const before = { ...localStorage };

		const [token] = await usableTokens();

		expect(moonraker.accessTokens).toContain(token);
		expect({ ...localStorage }).toEqual(before);
	});

	it('refreshes once and uses the new token until it expires', async () => {
		saveInFluidd(LOCALHOST, makeToken('access', -10), moonraker.issueTokens().refresh_token);

		const [first] = await usableTokens();
		const [second] = await usableTokens();

		expect(second).toBe(first);
		expect(moonraker.requests).toHaveLength(1);
	});

	it('has no usable token when Moonraker refuses to refresh it', async () => {
		saveInFluidd(LOCALHOST, makeToken('access', -10), makeToken('refresh', 3600));

		expect(await usableTokens()).toEqual([]);
	});

	it('has no usable token when Moonraker cannot be reached to refresh it', async () => {
		saveInFluidd(LOCALHOST, makeToken('access', -10), makeToken('refresh', 3600));
		moonraker.intercept = () => {
			throw new TypeError('Failed to fetch');
		};

		expect(await usableTokens()).toEqual([]);
	});

	it('keeps its own login for this tab only, after the one of Fluidd', async () => {
		saveInFluidd(LOCALHOST, makeToken('access', 3600), 'refresh');

		await auth.logIn('pi', 'correct');

		const tokens = await usableTokens();
		expect(tokens).toHaveLength(2);
		expect(tokens[0]).toBe(localStorage.getItem(`user-token-${LOCALHOST}`));
		expect(moonraker.accessTokens).toContain(tokens[1]);
		expect(Object.keys(localStorage)).toHaveLength(2);
	});

	it('says so when the password is wrong', async () => {
		await expect(auth.logIn('pi', 'wrong')).rejects.toThrow('Wrong user name or password');
		expect(await usableTokens()).toEqual([]);
	});

	describe('authFetch', () => {
		it('sends no token as long as Moonraker does not ask for a login', async () => {
			saveInFluidd(LOCALHOST, makeToken('access', 3600), 'refresh');

			await auth.authFetch('http://localhost/server/database/item', { method: 'POST', body: '{}' });

			expect(moonraker.requests).toMatchObject([{ method: 'POST', token: null }]);
		});

		it('sends the accepted login, and keeps the other headers', async () => {
			const { token, refresh_token: refreshToken } = moonraker.issueTokens();
			saveInFluidd(LOCALHOST, token, refreshToken);
			auth.setAcceptedLogin(auth.getLogins()[0]);
			const spy = vi.spyOn(window, 'fetch');

			await auth.authFetch('http://localhost/server/database/item', {
				headers: { 'Content-Type': 'application/json' },
			});

			const headers = new Headers(spy.mock.calls[0][1]?.headers);
			expect(headers.get('Authorization')).toBe(`Bearer ${token}`);
			expect(headers.get('Content-Type')).toBe('application/json');
		});

		it('refreshes the accepted login after it expired', async () => {
			const { refresh_token: refreshToken } = moonraker.issueTokens();
			saveInFluidd(LOCALHOST, makeToken('access', -10), refreshToken);
			auth.setAcceptedLogin(auth.getLogins()[0]);

			await auth.authFetch('http://localhost/server/database/item');

			expect(moonraker.accessTokens).toContain(moonraker.requests.at(-1)?.token);
		});
	});

	describe('authorizeSocketUrl', () => {
		const url = 'ws://localhost:7125/klippysocket';

		it('leaves the address alone when no login is needed', async () => {
			expect(await auth.authorizeSocketUrl(url)).toBe(url);
			expect(moonraker.requests).toEqual([]);
		});

		it('adds a one-shot token from the port the socket connects to', async () => {
			const { token, refresh_token: refreshToken } = moonraker.issueTokens();
			saveInFluidd(LOCALHOST, token, refreshToken);
			auth.setAcceptedLogin(auth.getLogins()[0]);

			expect(await auth.authorizeSocketUrl(url)).toBe(`${url}?token=ONESHOT`);
			expect(moonraker.requests.at(-1)?.url.href).toBe('http://localhost:7125/access/oneshot_token');
		});

		it('names cors_domains when the browser may not talk to that port', async () => {
			auth.setAcceptedLogin({ accessToken: makeToken('access', 3600), refreshToken: null });
			moonraker.intercept = () => {
				throw new TypeError('Failed to fetch');
			};

			await expect(auth.authorizeSocketUrl(url)).rejects.toThrow('cors_domains');
		});
	});
});
