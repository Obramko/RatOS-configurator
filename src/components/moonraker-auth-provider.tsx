'use client';
/* eslint-disable camelcase -- Moonraker's API */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useWebSocket, { ReadyState } from 'react-use-websocket';
import { version } from '@/package.json';
import { Button } from '@/components/common/button';
import { ErrorMessage } from '@/components/common/error-message';
import {
	AlertDialog,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { getAccessToken, getLogins, logIn, setAcceptedLogin } from '@/moonraker/auth';
import { MoonrakerAuthContext } from '@/moonraker/auth-context';
import { getWsURL } from '@/moonraker/hooks';
import type { JSONRPCResponse, JSONRPCResponseError } from '@/moonraker/types';

type AuthState = 'checking' | 'authorized' | 'login-required';

const REQUEST_TIMEOUT = 10 * 1000;
// Negative, to stay clear of the ids of useMoonraker, which shares the socket.
let requestId = 0;

/** Moonraker's websocket reports an HTTP 401 as "invalid params", so the message has to tell them apart. */
const isUnauthorized = (error: JSONRPCResponseError['error'] | null) =>
	error != null && (error.code === 401 || (error.code === -32602 && error.message.startsWith('Unauthorized')));

const reloadPage = () => window.location.reload();

interface MoonrakerAuthProviderProps extends React.PropsWithChildren {
	/** Called when this page was logged out from elsewhere. */
	onLoggedOut?: () => void;
}

/**
 * Makes sure that Moonraker accepts the requests of this page. If it refuses them without a login, the login
 * saved by Fluidd is used, or else the user is asked for one. `useMoonraker` waits until that is done.
 *
 * A connection can identify itself only once and all users of `useMoonraker` share one connection, so nothing
 * else may call `server.connection.identify`.
 */
export const MoonrakerAuthProvider: React.FC<MoonrakerAuthProviderProps> = ({ children, onLoggedOut = reloadPage }) => {
	const [state, setState] = useState<AuthState>('checking');
	const [attempt, setAttempt] = useState(0);
	const [wsUrl, setWsUrl] = useState(getWsURL());
	useEffect(() => {
		setWsUrl(getWsURL());
	}, []);
	/** What to call with the answer to each request. The error is null if there was none. */
	const pending = useRef(new Map<number, (error: JSONRPCResponseError['error'] | null) => void>());
	const isIdentified = useRef(false);
	const queue = useRef(Promise.resolve());

	const { sendJsonMessage, readyState } = useWebSocket(wsUrl, {
		onMessage: (message) => {
			let response: JSONRPCResponse;
			try {
				response = JSON.parse(message.data);
			} catch (e) {
				return;
			}
			if ('method' in response) {
				if (['notify_user_logged_out', 'notify_user_deleted'].includes(response.method)) {
					onUserLoggedOut();
				}
				return;
			}
			pending.current.get(response.id)?.('error' in response ? response.error : null);
		},
		// Everything is handled above. Don't render the whole page again for every message.
		filter: () => false,
		shouldReconnect: () => true,
		reconnectAttempts: Infinity,
		reconnectInterval: 3000,
		share: true,
	});

	/** Send a request and get its error, or null if there was none. */
	const request = useCallback(
		(method: string, params: object = {}) =>
			new Promise<JSONRPCResponseError['error'] | null>((resolve) => {
				const id = --requestId;
				const finish = (error: JSONRPCResponseError['error'] | null) => {
					window.clearTimeout(timeout);
					pending.current.delete(id);
					resolve(error);
				};
				const timeout = window.setTimeout(() => finish({ code: 0, message: 'Request timed out' }), REQUEST_TIMEOUT);
				pending.current.set(id, finish);
				sendJsonMessage({ jsonrpc: '2.0', method, params, id });
			}),
		[sendJsonMessage],
	);

	const authorize = useCallback(async (): Promise<AuthState> => {
		if (isIdentified.current) {
			return 'authorized';
		}
		if (!isUnauthorized(await request('server.info'))) {
			setAcceptedLogin(null);
			return 'authorized';
		}
		for (const login of getLogins()) {
			const accessToken = await getAccessToken(login);
			if (accessToken == null) {
				continue;
			}
			const error = await request('server.connection.identify', {
				client_name: 'RatOS Configurator',
				version,
				type: 'web',
				url: window.location.origin,
				access_token: accessToken,
			});
			if (error == null) {
				isIdentified.current = true;
				setAcceptedLogin(login);
				return 'authorized';
			}
		}
		return 'login-required';
	}, [request]);

	useEffect(() => {
		if (readyState !== ReadyState.OPEN) {
			isIdentified.current = false;
			pending.current.forEach((finish) => finish({ code: 0, message: 'Connection lost' }));
			// Keep the form open while the connection is lost, the user may be typing.
			setState((current) => (current === 'login-required' ? current : 'checking'));
			return;
		}
		let isStale = false;
		// One at a time: a second attempt could find the connection already identified by the first.
		queue.current = queue.current.then(async () => {
			const next = isStale ? null : await authorize();
			if (next != null && !isStale) {
				setState(next);
			}
		});
		return () => {
			isStale = true;
		};
	}, [readyState, attempt, authorize]);

	const onUserLoggedOut = useCallback(async () => {
		// Everybody is told when a user logs out, so check whether it concerns this connection.
		if (isIdentified.current && isUnauthorized(await request('server.info'))) {
			setState('checking');
			onLoggedOut();
		}
	}, [request, onLoggedOut]);

	const retry = useCallback(() => setAttempt((n) => n + 1), []);
	useEffect(() => {
		if (state === 'login-required') {
			// Fired when another tab changes the storage: the user may have logged in to Fluidd there.
			window.addEventListener('storage', retry);
			return () => window.removeEventListener('storage', retry);
		}
	}, [state, retry]);

	const context = useMemo(() => ({ authorized: state === 'authorized' }), [state]);
	return (
		<MoonrakerAuthContext.Provider value={context}>
			{children}
			{state === 'login-required' && <MoonrakerLoginDialog onLoggedIn={retry} />}
		</MoonrakerAuthContext.Provider>
	);
};

const MoonrakerLoginDialog: React.FC<{ onLoggedIn: () => void }> = ({ onLoggedIn }) => {
	const [error, setError] = useState<string | null>(null);
	const [isLoading, setIsLoading] = useState(false);
	const onSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		const data = new FormData(e.currentTarget);
		setIsLoading(true);
		setError(null);
		try {
			await logIn(String(data.get('username')), String(data.get('password')));
			onLoggedIn();
		} catch (e) {
			setError(e instanceof Error ? e.message : 'Unknown error');
		} finally {
			setIsLoading(false);
		}
	};
	return (
		<AlertDialog open={true}>
			<AlertDialogContent>
				<form onSubmit={onSubmit} className="grid gap-4">
					<AlertDialogHeader>
						<AlertDialogTitle>Log in to Moonraker</AlertDialogTitle>
						<AlertDialogDescription>
							Moonraker does not accept this browser without a login. Use the same user as in Fluidd. If you log in to
							Fluidd at {window.location.origin} instead, this page continues by itself.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<div className="grid gap-2">
						<Label htmlFor="moonraker-username">User name</Label>
						<Input id="moonraker-username" name="username" autoComplete="username" required />
					</div>
					<div className="grid gap-2">
						<Label htmlFor="moonraker-password">Password</Label>
						<Input id="moonraker-password" name="password" type="password" autoComplete="current-password" required />
					</div>
					{error != null && <ErrorMessage>{error}</ErrorMessage>}
					<AlertDialogFooter>
						<Button type="submit" disabled={isLoading}>
							Log in
						</Button>
					</AlertDialogFooter>
				</form>
			</AlertDialogContent>
		</AlertDialog>
	);
};
