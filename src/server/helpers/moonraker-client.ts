import { createConnection } from 'net';
import path from 'path';

const REQUEST_TIMEOUT = 60 * 1000;
const END_OF_MESSAGE = '\x03';

let requestId = 0;

/** Moonraker received the request and answered with an error. */
export class MoonrakerError extends Error {
	/** Moonraker wants a login. Its JSON-RPC API reports this as "invalid params", so the code isn't enough. */
	readonly isUnauthorized: boolean;
	constructor(error: { code: number; message: string }) {
		super(error.message);
		this.isUnauthorized = error.code === -32602 && error.message.startsWith('Unauthorized');
	}
}

/** Resolves with null if there is nothing to connect to. */
const requestOverSocket = (id: number, body: string) =>
	new Promise<any>((resolve, reject) => {
		const socketPath = path.join(process.env.KLIPPER_CONFIG_PATH ?? '', '..', 'comms', 'moonraker.sock');
		let isConnected = false;
		let buffer = '';
		const socket = createConnection(socketPath, () => {
			isConnected = true;
			socket.write(body + END_OF_MESSAGE);
		});
		socket.setEncoding('utf8');
		socket.setTimeout(REQUEST_TIMEOUT, () => socket.destroy(new Error('Moonraker did not answer in time')));
		socket.on('data', (data) => {
			const messages = (buffer + data).split(END_OF_MESSAGE);
			buffer = messages.pop() ?? '';
			// Moonraker sends its notifications to every connection.
			try {
				const response = messages.map((message) => JSON.parse(message)).find((message) => message.id === id);
				if (response != null) {
					resolve(response);
					socket.destroy();
				}
			} catch (e) {
				reject(e);
				socket.destroy();
			}
		});
		socket.on('error', (error) => (isConnected ? reject(error) : resolve(null)));
		socket.on('close', () => reject(new Error('Moonraker closed the connection without an answer')));
	});

/**
 * Send a request to Moonraker on this machine and get its result.
 *
 * Moonraker's Unix socket needs no login, not even with `force_logins`: it is protected by its file permissions.
 * HTTP on localhost is only used if there is no socket.
 *
 * @throws MoonrakerError if Moonraker answers with an error, any other error if there is no answer.
 */
export const moonrakerRequest = async (method: string, params: object = {}): Promise<any> => {
	const id = ++requestId;
	const body = JSON.stringify({ jsonrpc: '2.0', method, params, id });
	let response = await requestOverSocket(id, body);
	if (response == null) {
		const httpResponse = await fetch('http://localhost:7125/server/jsonrpc', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body,
		});
		response = await httpResponse.json();
	}
	if (response.error != null) {
		throw new MoonrakerError(response.error);
	}
	return response.result;
};
