/**
 * A small in-memory stand-in for Moonraker: its database over HTTP and over the websocket,
 * with the status codes and response bodies of the real one.
 */
export type FakeRequest = { method: string; url: URL; token: string | null; body: any };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const error = (status: number, message: string) => json(status, { error: { code: status, message, traceback: '' } });

export class FakeMoonraker {
	db: Record<string, unknown> = {};
	requests: FakeRequest[] = [];
	sockets: { url: string; receive: (message: object) => void; close: () => void }[] = [];
	/** Return a response to override the default behavior, for example to refuse one request. */
	intercept: (req: FakeRequest) => Response | null | undefined = () => null;

	refuse = () => error(401, 'Unauthorized');
	fail = (status: number) => error(status, 'Something went wrong');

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
					this.receive({ jsonrpc: '2.0', id, ...moonraker.rpc(method, params) });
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

	private rpc(method: string, params: any): { result: unknown } | { error: { code: number; message: string } } {
		switch (method) {
			case 'server.database.get_item':
				return params.key in this.db
					? { result: { ...params, value: this.db[params.key] } }
					: { error: { code: -32601, message: `Key '${params.key}' in namespace 'RatOS' not found` } };
			default:
				return { error: { code: -32601, message: 'Method not found' } };
		}
	}

	private handle({ method, url, body }: FakeRequest): Response {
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
