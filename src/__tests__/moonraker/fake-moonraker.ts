/* eslint-disable camelcase */
/**
 * A small in-memory stand-in for Moonraker: its database and its logins, over HTTP and over the
 * websocket, with the status codes and response bodies of the real one.
 */
export type FakeRequest = { method: string; url: URL; token: string | null; body: any };

/** A token with the same payload fields as Moonraker's. The signature is not checked by the browser. */
export const makeToken = (type: 'access' | 'refresh', expiresInSeconds: number, username = 'pi') => {
	const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
	const payload = { iss: 'Moonraker', aud: 'Moonraker', username, token_type: type, exp, jti: Math.random() };
	const encoded = btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
	return `eyJhbGciOiJFZERTQSJ9.${encoded}.c2lnbmF0dXJl`;
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const error = (status: number, message: string) => json(status, { error: { code: status, message, traceback: '' } });

interface FakeSocket {
	url: string;
	/** The token this connection identified with. */
	token: string | null;
	receive: (message: object) => void;
	close: () => void;
}

export class FakeMoonraker {
	db: Record<string, unknown> = {};
	/** What `force_logins: True` does once a user exists. Nobody is trusted without a token. */
	loginRequired = false;
	accessTokens = new Set<string>();
	refreshTokens = new Set<string>();
	password = 'correct';
	requests: FakeRequest[] = [];
	sockets: FakeSocket[] = [];
	calls: { method: string; params: any }[] = [];
	/** Return a response to override the default behavior, for example to refuse one request. */
	intercept: (req: FakeRequest) => Response | null | undefined = () => null;

	refuse = () => error(401, 'Unauthorized');
	fail = (status: number) => error(status, 'Something went wrong');

	issueTokens(accessExpiresIn = 3600) {
		const token = makeToken('access', accessExpiresIn);
		const refreshToken = makeToken('refresh', 90 * 24 * 3600);
		this.accessTokens.add(token);
		this.refreshTokens.add(refreshToken);
		return { token, refresh_token: refreshToken };
	}

	fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
		const url = new URL(String(input), 'http://localhost');
		const req: FakeRequest = {
			method: init.method ?? 'GET',
			url,
			token: new Headers(init.headers).get('Authorization')?.replace('Bearer ', '') ?? null,
			body: init.body ? JSON.parse(String(init.body)) : null,
		};
		this.requests.push(req);
		return this.intercept(req) ?? this.handle(req);
	};

	/** Everything a request over the websocket needs, to be used as the global WebSocket. */
	createWebSocketClass() {
		const moonraker = this;
		return class FakeWebSocket {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;
			readyState = FakeWebSocket.CONNECTING;
			token: string | null = null;
			onopen?: (event: unknown) => void;
			onclose?: (event: unknown) => void;
			onmessage?: (event: { data: string }) => void;
			constructor(public url: string) {
				moonraker.sockets.push(this);
				setTimeout(() => {
					this.readyState = FakeWebSocket.OPEN;
					this.onopen?.({});
				});
			}
			send(data: string) {
				const { id, method, params } = JSON.parse(data);
				setTimeout(() => {
					this.receive({ jsonrpc: '2.0', id, ...moonraker.rpc(this, method, params) });
				});
			}
			receive(message: object) {
				this.onmessage?.({ data: JSON.stringify(message) });
			}
			close() {
				this.readyState = FakeWebSocket.CLOSED;
				this.onclose?.({});
			}
		};
	}

	/**
	 * A user logs out in another client. Moonraker ends all sessions of that user and tells every client,
	 * but closes no connection. All tokens here belong to the user "pi".
	 */
	logOut(username = 'pi') {
		if (username === 'pi') {
			this.accessTokens.clear();
			this.refreshTokens.clear();
		}
		for (const socket of this.sockets) {
			socket.receive({ jsonrpc: '2.0', method: 'notify_user_logged_out', params: [{ username }] });
			if (username === 'pi') {
				socket.token = null;
			}
		}
	}

	private rpc(
		socket: FakeSocket,
		method: string,
		params: any,
	): { result: unknown } | { error: { code: number; message: string } } {
		this.calls.push({ method, params });
		if (method === 'server.connection.identify') {
			if (socket.token != null) {
				return { error: { code: 400, message: 'Connection already identified: {}' } };
			}
			if (!this.accessTokens.has(params.access_token)) {
				return { error: { code: -32602, message: 'Unauthorized' } };
			}
			socket.token = params.access_token;
			return { result: { connection_id: this.sockets.length } };
		}
		if (this.loginRequired && socket.token == null) {
			// Moonraker's websocket turns its status 401 into this code.
			return { error: { code: -32602, message: 'Unauthorized' } };
		}
		switch (method) {
			case 'server.info':
				return { result: { klippy_connected: true, klippy_state: 'ready', websocket_count: 1 } };
			case 'server.database.get_item':
				return params.key in this.db
					? { result: { ...params, value: this.db[params.key] } }
					: { error: { code: -32601, message: `Key '${params.key}' in namespace 'RatOS' not found` } };
			default:
				return { error: { code: -32601, message: 'Method not found' } };
		}
	}

	private handle({ method, url, token, body }: FakeRequest): Response {
		if (token != null && !this.accessTokens.has(token)) {
			// A bad token is refused even if the client would be trusted without one.
			return error(401, 'JWT Decode Error');
		}
		if (url.pathname === '/access/login') {
			if (body.password !== this.password) {
				return error(400, 'Bad Request');
			}
			return json(200, { result: { username: body.username, ...this.issueTokens(), action: 'user_logged_in' } });
		}
		if (url.pathname === '/access/refresh_jwt') {
			if (!this.refreshTokens.has(body.refresh_token)) {
				return error(401, 'Invalid Refresh Token');
			}
			return json(200, { result: { username: 'pi', token: this.issueTokens().token, action: 'user_jwt_refresh' } });
		}
		if (this.loginRequired && token == null) {
			return this.refuse();
		}
		if (url.pathname === '/access/oneshot_token') {
			return json(200, { result: 'ONESHOT' });
		}
		if (url.pathname !== '/server/database/item') {
			return error(404, 'Not Found');
		}
		const key = url.searchParams.get('key');
		if (method === 'POST') {
			this.db[body.key] = body.value;
			return json(200, { result: body });
		}
		if (Object.keys(this.db).length === 0) {
			return error(404, "Namespace 'RatOS' not found");
		}
		if (key != null && !(key in this.db)) {
			return error(404, `Key '${key}' in namespace 'RatOS' not found`);
		}
		const value = key == null ? { ...this.db } : this.db[key];
		if (method === 'DELETE') {
			delete this.db[key!];
		}
		return json(200, { result: { namespace: 'RatOS', key, value } });
	}
}
