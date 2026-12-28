import { existsSync } from 'fs';
import { rm, writeFile } from 'fs/promises';
import { NextApiHandler, NextApiRequest } from 'next';
import path from 'path';
import { getLogger } from '@/server/helpers/logger';
import { moonrakerRequest } from '@/server/helpers/moonraker-client';
import { getErrorMessage } from '@/utils/exception-handling';

const KEEP_ANSWER_MS = 10 * 1000;
const MOONRAKER_TIMEOUT_MS = 5 * 1000;

let lastAnswer: { isLoginRequired: boolean; expires: number } | null = null;
/** Access tokens that Moonraker accepted, and until when to believe that. */
const validTokens = new Map<string, number>();

/** Exists while Moonraker requires a login, so that this is also known while Moonraker is down. */
const getMarkerPath = () => path.join(process.env.RATOS_DATA_DIR ?? '', '.moonraker-login-required');

const remember = async (isLoginRequired: boolean) => {
	try {
		if (isLoginRequired && !existsSync(getMarkerPath())) {
			await writeFile(getMarkerPath(), '');
		} else if (!isLoginRequired && existsSync(getMarkerPath())) {
			await rm(getMarkerPath(), { force: true });
		}
	} catch (e) {
		getLogger().error(`Failed to remember whether Moonraker requires a login: ${getErrorMessage(e)}`);
	}
};

/** True if `force_logins` is on in Moonraker and there is a user. */
const isLoginRequired = async () => {
	if (lastAnswer != null && lastAnswer.expires > Date.now()) {
		return lastAnswer.isLoginRequired;
	}
	let timeout: NodeJS.Timeout | undefined;
	try {
		const info = await Promise.race([
			moonrakerRequest('access.info'),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => reject(new Error('Moonraker did not answer in time')), MOONRAKER_TIMEOUT_MS);
			}),
		]);
		lastAnswer = { isLoginRequired: info.login_required === true, expires: Date.now() + KEEP_ANSWER_MS };
		await remember(lastAnswer.isLoginRequired);
		return lastAnswer.isLoginRequired;
	} catch (e) {
		return existsSync(getMarkerPath());
	} finally {
		clearTimeout(timeout);
	}
};

const isLoopback = (address?: string) => address != null && /^(::1|(::ffff:)?127(\.\d+){3})$/.test(address.trim());

/**
 * True for a program on this machine that connects directly, such as the `ratos` command line tool.
 * nginx also connects from this machine, but always says in X-Real-IP for whom.
 */
const isLocalProgram = (req: NextApiRequest) => {
	// Next.js adds the address of the connection if this header is missing.
	const forwardedFor = [req.headers['x-forwarded-for'] ?? []].flat().join(',');
	return (
		isLoopback(req.socket.remoteAddress) &&
		req.headers['x-real-ip'] == null &&
		(forwardedFor === '' || forwardedFor.split(',').every(isLoopback))
	);
};

const hasValidToken = async (req: NextApiRequest) => {
	const token = req.headers.authorization;
	if (token == null || !token.startsWith('Bearer ')) {
		return false;
	}
	const now = Date.now();
	validTokens.forEach((expires, validToken) => expires <= now && validTokens.delete(validToken));
	if (validTokens.has(token)) {
		return true;
	}
	try {
		const res = await fetch('http://localhost:7125/access/user', {
			headers: { Authorization: token },
			signal: AbortSignal.timeout(MOONRAKER_TIMEOUT_MS),
		});
		if (res.ok) {
			validTokens.set(token, now + KEEP_ANSWER_MS);
		}
		return res.ok;
	} catch (e) {
		getLogger().error(`Failed to check a login with Moonraker: ${getErrorMessage(e)}`);
		return false;
	}
};

/**
 * Protects an API route with Moonraker's login. If Moonraker works without one, so does the route.
 * Every route needs this, except for those that only return public files.
 */
export const requireLogin =
	(handler: NextApiHandler): NextApiHandler =>
	async (req, res) => {
		if (isLocalProgram(req) || !(await isLoginRequired()) || (await hasValidToken(req))) {
			return handler(req, res);
		}
		return res.status(401).json({ result: 'error', data: { message: 'Log in to Moonraker first' } });
	};
