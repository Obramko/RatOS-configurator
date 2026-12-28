import { afterEach, expect, it, vi } from 'vitest';
import { apiFetch } from '@/moonraker/api-fetch';

afterEach(() => {
	vi.unstubAllGlobals();
});

// Next.js also renders the pages on the server, for visitors that may not be logged in.
it('does not pass for a program on the printer while a page is rendered on the server', async () => {
	const requests: Headers[] = [];
	vi.stubGlobal('fetch', async (_: string, init?: RequestInit) => {
		requests.push(new Headers(init?.headers));
		return new Response(null, { status: 401 });
	});

	const res = await apiFetch('http://127.0.0.1:3000/configure/api/trpc/version', { headers: { a: 'b' } });

	// The browser repeats the request, there is no login to wait for here.
	expect(res.status).toBe(401);
	expect(requests).toHaveLength(1);
	expect(requests[0].get('a')).toBe('b');
	expect(requests[0].get('X-Real-IP')).toBeTruthy();
});
