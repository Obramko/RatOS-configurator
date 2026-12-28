'use client';
/* eslint-disable camelcase -- Moonraker's API */
import md5 from 'md5';
import { getHost } from '@/helpers/util';

/**
 * Moonraker's logins, for the case that it refuses clients without one (`force_logins`, or an address
 * that isn't in `trusted_clients`). Tokens must never be logged.
 */
export interface MoonrakerLogin {
	accessToken: string | null;
	refreshToken: string | null;
}

const OWN_REFRESH_TOKEN_KEY = 'ratos-configurator-refresh-token';
const EXPIRY_MARGIN = 30; // seconds

/** Access tokens received by this page, by the refresh token they belong to. */
const refreshedTokens = new Map<string, string>();
let acceptedLogin: MoonrakerLogin | null = null;
const acceptedListeners = new Set<() => void>();

const isValid = (token: string | null | undefined): token is string => {
	try {
		const payload = token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
		return JSON.parse(atob(payload)).exp > Date.now() / 1000 + EXPIRY_MARGIN;
	} catch (e) {
		return false;
	}
};

const getHostname = (url: string) => {
	try {
		return new URL(url).hostname;
	} catch (e) {
		return null;
	}
};

/**
 * The addresses under which Fluidd may have saved the login for this Moonraker. Fluidd's own list comes
 * first. The tokens of other printers in that list must not be sent to this one.
 */
const getFluiddApiUrls = () => {
	const host = getHost();
	let instances: ({ apiUrl?: string; active?: boolean } | null)[] = [];
	try {
		instances = Array.from(JSON.parse(localStorage.getItem('appInstances') ?? '[]') ?? []);
	} catch (e) {
		// Not readable, the default addresses remain.
	}
	const urls = instances
		.flatMap((i) => (i?.apiUrl != null ? [{ apiUrl: i.apiUrl, active: i.active === true }] : []))
		.filter((i) => getHostname(i.apiUrl) === getHostname(`http://${host}`))
		.sort((a, b) => Number(b.active) - Number(a.active))
		.map((i) => i.apiUrl);
	return Array.from(new Set([...urls, `http://${host}`, `http://${host}:7125`]));
};

/** All logins saved in this browser that may be good for this Moonraker, best one first. */
export const getLogins = (): MoonrakerLogin[] => {
	const logins = getFluiddApiUrls().map((url) => ({
		// Read only: these belong to Fluidd.
		accessToken: localStorage.getItem(`user-token-${md5(url)}`),
		refreshToken: localStorage.getItem(`refresh-token-${md5(url)}`),
	}));
	logins.push({ accessToken: null, refreshToken: sessionStorage.getItem(OWN_REFRESH_TOKEN_KEY) });
	return logins.filter((login) => login.accessToken != null || login.refreshToken != null);
};

const post = (path: string, body: object) =>
	window.fetch(`http://${getHost()}${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});

/** A token that has not expired, or null if there is none and Moonraker doesn't give a new one. */
export const getAccessToken = async ({ accessToken, refreshToken }: MoonrakerLogin): Promise<string | null> => {
	if (isValid(accessToken)) {
		return accessToken;
	}
	if (refreshToken == null) {
		return null;
	}
	const refreshed = refreshedTokens.get(refreshToken);
	if (isValid(refreshed)) {
		return refreshed;
	}
	try {
		const res = await post('/access/refresh_jwt', { refresh_token: refreshToken });
		if (!res.ok) {
			return null;
		}
		const token: string = (await res.json()).result.token;
		refreshedTokens.set(refreshToken, token);
		return token;
	} catch (e) {
		return null;
	}
};

/** Log in with a password. The login is forgotten when the browser tab is closed. */
export const logIn = async (username: string, password: string) => {
	const res = await post('/access/login', { username, password });
	if (res.status === 400) {
		// Current Moonraker writes the reason to its log only.
		throw new Error('Wrong user name or password');
	}
	if (!res.ok) {
		throw new Error(`Moonraker refused the login with HTTP status ${res.status}`);
	}
	const body = await res.json();
	refreshedTokens.set(body.result.refresh_token, body.result.token);
	sessionStorage.setItem(OWN_REFRESH_TOKEN_KEY, body.result.refresh_token);
};

/** The login Moonraker asked for and accepted, or null if it works without one. */
export const setAcceptedLogin = (login: MoonrakerLogin | null) => {
	acceptedLogin = login;
	acceptedListeners.forEach((listener) => listener());
};

export const isLoggedIn = () => acceptedLogin != null;

/** Calls the listener whenever Moonraker accepts this page, with or without a login. */
export const onAccepted = (listener: () => void) => {
	acceptedListeners.add(listener);
	return () => {
		acceptedListeners.delete(listener);
	};
};

/** `fetch` for Moonraker, with the user's login if Moonraker needs one. */
export const authFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
	const token = acceptedLogin == null ? null : await getAccessToken(acceptedLogin);
	if (token == null) {
		return window.fetch(url, init);
	}
	return window.fetch(url, { ...init, headers: { ...init?.headers, Authorization: `Bearer ${token}` } });
};

/**
 * Browsers can't add a header to a websocket. A one-shot token is made for this: it works once, within a few
 * seconds, for the same client and port. So it has to come from the port that the socket connects to.
 */
export const authorizeSocketUrl = async (url: string) => {
	if (acceptedLogin == null) {
		return url;
	}
	let res: Response;
	try {
		res = await authFetch(`http://${new URL(url).host}/access/oneshot_token`);
	} catch (e) {
		throw new Error(
			`The browser may not connect to Moonraker at ${new URL(url).host}. Is ${window.location.origin} listed in cors_domains in moonraker.conf?`,
		);
	}
	if (!res.ok) {
		throw new Error(`Moonraker refused access to ${new URL(url).host} with HTTP status ${res.status}`);
	}
	return `${url}?token=${(await res.json()).result}`;
};
