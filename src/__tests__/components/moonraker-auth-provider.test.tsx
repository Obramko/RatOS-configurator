/** @vitest-environment jsdom */
/* eslint-disable camelcase */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMoonraker, makeToken } from '@/__tests__/moonraker/fake-moonraker';
import { MoonrakerAuthProvider } from '@/components/moonraker-auth-provider';
import { useMoonraker } from '@/moonraker/hooks';
import { setAcceptedLogin } from '@/moonraker/auth';

vi.mock('@/app/_helpers/logger', () => ({
	getLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

const FLUIDD_LOCALHOST = '86a9106ae65537651a8e456835b316ab'; // md5 of http://localhost

/** Reads a setting as the page does, and shows the state of the connection. */
const Page = () => {
	const { status, getItem } = useMoonraker();
	const [printer, setPrinter] = React.useState<unknown>('loading');
	React.useEffect(() => {
		getItem('RatOS', 'Printer' as '__recoil').then(setPrinter, () => {
			// Rejected when the page is closed before it is connected.
		});
	}, [getItem]);
	return (
		<>
			<p>status: {status}</p>
			<p>printer: {String(printer)}</p>
		</>
	);
};

describe('MoonrakerAuthProvider', () => {
	let moonraker: FakeMoonraker;
	const onLoggedOut = vi.fn();

	const open = () =>
		render(
			<MoonrakerAuthProvider onLoggedOut={onLoggedOut}>
				<Page />
			</MoonrakerAuthProvider>,
		);
	const logInToFluidd = () => {
		const { token, refresh_token: refreshToken } = moonraker.issueTokens();
		localStorage.setItem(`user-token-${FLUIDD_LOCALHOST}`, token);
		localStorage.setItem(`refresh-token-${FLUIDD_LOCALHOST}`, refreshToken);
		return token;
	};
	const submit = (password: string) => {
		fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'pi' } });
		fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
		fireEvent.click(screen.getByRole('button', { name: 'Log in' }));
	};
	const identifications = () => moonraker.calls.filter((c) => c.method === 'server.connection.identify');

	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		setAcceptedLogin(null);
		onLoggedOut.mockReset();
		moonraker = new FakeMoonraker();
		moonraker.db = { __db_version: 2, Printer: 'v-core-4' };
		vi.stubGlobal('fetch', moonraker.fetch);
		vi.stubGlobal('WebSocket', moonraker.createWebSocketClass());
		vi.spyOn(console, 'log').mockImplementation(() => {});
	});
	afterEach(cleanup);

	it('changes nothing for a client that Moonraker trusts', async () => {
		// An old login in Fluidd must not be used: Moonraker refuses a bad token even from a trusted client.
		localStorage.setItem(`user-token-${FLUIDD_LOCALHOST}`, makeToken('access', 3600));
		open();

		await screen.findByText('status: connected');
		await screen.findByText('printer: v-core-4');

		expect(screen.queryByRole('alertdialog')).toBeNull();
		expect(identifications()).toEqual([]);
		expect(moonraker.requests.map((r) => r.token)).toEqual([null]);
	});

	it('uses the login of Fluidd', async () => {
		moonraker.loginRequired = true;
		const token = logInToFluidd();
		open();

		await screen.findByText('status: connected');
		await screen.findByText('printer: v-core-4');

		expect(screen.queryByRole('alertdialog')).toBeNull();
		expect(identifications()).toMatchObject([{ params: { access_token: token } }]);
		expect(moonraker.requests.map((r) => r.token)).toEqual([token]);
	});

	it('asks for a login and loads nothing before it is given', async () => {
		moonraker.loginRequired = true;
		open();

		await screen.findByRole('alertdialog');
		expect(screen.getByText('status: connecting')).toBeTruthy();
		expect(screen.getByText('printer: loading')).toBeTruthy();
		expect(moonraker.requests).toEqual([]);

		submit('wrong');
		await screen.findByText('Wrong user name or password');
		expect(screen.getByText('printer: loading')).toBeTruthy();

		submit('correct');
		await screen.findByText('printer: v-core-4');
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});

	it('asks for a login when Moonraker no longer accepts the one of Fluidd', async () => {
		moonraker.loginRequired = true;
		logInToFluidd();
		moonraker.logOut();
		open();

		await screen.findByRole('alertdialog');
		expect(screen.getByText('printer: loading')).toBeTruthy();
	});

	it('goes on when the user logs in to Fluidd in another tab', async () => {
		moonraker.loginRequired = true;
		open();
		await screen.findByRole('alertdialog');

		act(() => {
			logInToFluidd();
			// One event for each of the two tokens.
			window.dispatchEvent(new StorageEvent('storage', { key: `user-token-${FLUIDD_LOCALHOST}` }));
		});
		act(() => {
			window.dispatchEvent(new StorageEvent('storage', { key: `refresh-token-${FLUIDD_LOCALHOST}` }));
		});

		await screen.findByText('printer: v-core-4');
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});

	it('identifies again after a reconnect', async () => {
		moonraker.loginRequired = true;
		const token = logInToFluidd();
		open();
		await screen.findByText('status: connected');

		act(() => moonraker.sockets[0].close());
		await screen.findByText('status: connecting');
		await waitFor(() => expect(screen.getByText('status: connected')).toBeTruthy(), { timeout: 5000 });

		expect(moonraker.sockets.map((s) => s.token)).toEqual([token, token]);
	});

	it('leaves the page when the user logs out elsewhere', async () => {
		moonraker.loginRequired = true;
		logInToFluidd();
		open();
		await screen.findByText('status: connected');

		act(() => moonraker.logOut());

		await waitFor(() => expect(onLoggedOut).toHaveBeenCalledTimes(1));
		expect(screen.getByText('status: connecting')).toBeTruthy();
	});

	it('stays when another user logs out', async () => {
		moonraker.loginRequired = true;
		logInToFluidd();
		open();
		await screen.findByText('status: connected');
		const before = moonraker.calls.length;

		act(() => moonraker.logOut('somebody else'));

		await waitFor(() => expect(moonraker.calls.length).toBeGreaterThan(before));
		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
		expect(onLoggedOut).not.toHaveBeenCalled();
		expect(screen.getByText('status: connected')).toBeTruthy();
	});
});
