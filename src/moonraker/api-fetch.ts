'use client';
import { toast } from 'sonner';
import { authFetch, isLoggedIn, onAccepted } from '@/moonraker/auth';

const RETRY_INTERVAL = 10 * 1000;

/**
 * `fetch` for the configurator's own API, which needs a login whenever Moonraker does.
 *
 * A refused request waits until Moonraker accepts a login, the user is asked for one in the meantime. It is
 * also repeated from time to time, because the login could have been switched off.
 */
export const apiFetch = async (url: RequestInfo | URL, init?: RequestInit) => {
	if (typeof window === 'undefined') {
		// Next.js also renders the pages on the server. Whoever asked for the page may not be logged in, so the
		// request must not pass for one of a program on the printer. If it is refused, the browser repeats it.
		const headers = new Headers(init?.headers);
		headers.set('X-Real-IP', 'server-side rendering');
		return fetch(url, { ...init, headers });
	}
	let isAccepted = false;
	let wake = () => {
		isAccepted = true;
	};
	const removeListener = onAccepted(() => wake());
	try {
		while (true) {
			isAccepted = false;
			const res = await authFetch(url, init);
			if (res.status !== 401) {
				return res;
			}
			if (!isAccepted) {
				await new Promise<void>((resolve) => {
					const timeout = setTimeout(resolve, RETRY_INTERVAL);
					wake = () => {
						clearTimeout(timeout);
						isAccepted = true;
						resolve();
					};
					init?.signal?.addEventListener('abort', wake, { once: true });
				});
			}
		}
	} finally {
		removeListener();
	}
};

/** Download a file from the configurator's own API. A link can't carry a login. */
export const downloadFile = async (url: string) => {
	if (!isLoggedIn()) {
		window.location.href = url;
		return;
	}
	try {
		const res = await apiFetch(url);
		const name = res.headers.get('Content-Disposition')?.match(/filename=([^;]+)/)?.[1];
		if (!res.ok || name == null) {
			throw new Error((await res.json()).data?.message ?? `HTTP status ${res.status}`);
		}
		const link = document.createElement('a');
		link.href = URL.createObjectURL(await res.blob());
		link.download = name;
		link.click();
		// Not at once: some browsers start the download later.
		setTimeout(() => URL.revokeObjectURL(link.href), 60 * 1000);
	} catch (e) {
		toast.error('Download failed', { description: e instanceof Error ? e.message : undefined });
	}
};
