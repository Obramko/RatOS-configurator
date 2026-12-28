import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { createServer, Server } from 'net';
import { tmpdir } from 'os';
import path from 'path';

export type Answer = { result: unknown } | { error: { code: number; message: string } };
export type RpcRequest = { id: number; method: string; params: unknown };

/** A `printer_data` directory with a stand-in for Moonraker's Unix socket. */
export class FakeMoonrakerSocket {
	readonly printerData = mkdtempSync(path.join(tmpdir(), 'moonraker-'));
	/** What KLIPPER_CONFIG_PATH has to be to find the socket. */
	readonly configPath = path.join(this.printerData, 'config');
	requests: Omit<RpcRequest, 'id'>[] = [];
	answers: Record<string, Answer> = {};
	server: Server | null = null;

	listen(onRequest: (request: RpcRequest) => string[] = this.answer) {
		mkdirSync(path.join(this.printerData, 'comms'));
		return new Promise<void>((resolve) => {
			this.server = createServer((connection) => {
				let buffer = '';
				connection.on('data', (data) => {
					buffer += data;
					if (buffer.endsWith('\x03')) {
						onRequest(JSON.parse(buffer.slice(0, -1))).forEach((chunk) => connection.write(chunk));
					}
				});
			}).listen(path.join(this.printerData, 'comms', 'moonraker.sock'), resolve);
		});
	}

	private answer = ({ id, method, params }: RpcRequest) => {
		this.requests.push({ method, params });
		return [JSON.stringify({ jsonrpc: '2.0', id, ...this.answers[method] }) + '\x03'];
	};

	remove() {
		this.server?.close();
		rmSync(this.printerData, { recursive: true });
	}
}
