import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProcessOutput, Shell } from 'zx';
import { InstallStep } from '@/cli/components/install-progress';
import { replaceSection } from '@/cli/moonraker-conf';
import { moonrakerRequest } from '@/server/helpers/moonraker-client';
import { getErrorMessage } from '@/utils/exception-handling';

export interface FluiddVersion {
	name: string;
	/** Has to be the one in the release's release_info.json, Moonraker gets its updates from there. */
	repo: string;
	/** Shown in the update manager. */
	description: string;
	hasBeta: boolean;
}

export const fluiddVersions = {
	fluidd: {
		name: 'Fluidd with the RatOS features',
		repo: 'Obramko/fluidd',
		description: 'Fluidd with the RatOS features',
		hasBeta: false,
	},
	'fluidd-vanilla': {
		name: 'Fluidd',
		repo: 'fluidd-core/fluidd',
		description: 'Fluidd Web Interface',
		hasBeta: true,
	},
	'fluidd-experimental': {
		name: 'RatOS Fluidd',
		repo: 'Rat-OS/fluidd',
		description: 'Experimental: Fluidd Web Interface (RatOS Fork)',
		hasBeta: true,
	},
} satisfies Record<string, FluiddVersion>;

const THEME_OPTIONS = `type: git_repo
path: ~/printer_data/config/.fluidd-theme
primary_branch: main
origin: https://github.com/Rat-OS/fluidd-theme
is_system_service: false
info_tags:
	desc: Experimental: RatOS Fluidd Theme`;

/**
 * RatOS used to remove its sections without their last, indented line. That line then belongs to the option before
 * it. Moonraker complains about that, or doesn't start.
 */
const LEFTOVERS =
	/(?<!info_tags:\n?)\n?(\tdesc: Experimental: (Fluidd Web Interface \(RatOS Fork\)|RatOS Fluidd Theme))+$/gm;

export const checkChannel = (version: FluiddVersion, channel: string) => {
	if (channel === 'beta' && !version.hasBeta) {
		throw new Error(`${version.name} has no beta channel, only stable releases.`);
	}
};

const readReleaseInfo = async (directory: string) =>
	JSON.parse(await readFile(path.join(directory, 'release_info.json'), 'utf-8'));

/** The error of a failed command also contains where in the code it was started. */
const getMessage = (e: unknown) => ((e instanceof ProcessOutput && e.stderr) || getErrorMessage(e)).trim();

/** Like `existsSync`, but also true for a link to something that is missing. */
const isPresent = (file: string) =>
	lstat(file).then(
		() => true,
		() => false,
	);

/**
 * Save the settings of Fluidd to a file that Fluidd's "Restore" button accepts. Returns null if there are none.
 * The name looks like Klipper's backups of printer.cfg, which the debug zip leaves out.
 */
const saveSettings = async (configPath: string, fluiddPath: string) => {
	let data: unknown;
	try {
		data = (await moonrakerRequest('server.database.get_item', { namespace: 'fluidd' })).value;
	} catch (e) {
		if (/^Namespace .* not found/.test(getErrorMessage(e))) {
			return null;
		}
		throw new Error(`Could not get the saved settings of Fluidd from Moonraker: ${getErrorMessage(e)}`);
	}
	const { version } = await readReleaseInfo(fluiddPath).catch(() => ({ version: 'unknown' }));
	const now = new Date();
	const time = [
		now.getFullYear(),
		now.getMonth() + 1,
		now.getDate(),
		now.getHours(),
		now.getMinutes(),
		now.getSeconds(),
	]
		.map((part) => String(part).padStart(2, '0'))
		.join('')
		.replace(/(.{6})$/, '_$1');
	const file = path.join(configPath, `fluidd-settings-${time}.json`);
	await writeFile(file, JSON.stringify({ meta: { app: 'Fluidd', version, type: 'settings-backup' }, data }));
	return file;
};

/**
 * Install a version of Fluidd, or the newest release of the same one, and make it the web interface.
 * If anything fails, everything is put back and an error is thrown.
 */
export const installFluidd = async (
	version: FluiddVersion,
	{
		channel,
		paths,
		$$,
		onProgress,
		onStep,
	}: {
		channel: string;
		paths: { home: string; config: string; nginx: string };
		$$: Shell;
		onProgress: (text: string) => void;
		onStep: (step: InstallStep) => void;
	},
) => {
	const fluidd = path.join(paths.home, 'fluidd');
	const theme = path.join(paths.config, '.fluidd-theme');
	const moonrakerConfig = path.join(paths.config, 'moonraker.conf');
	const available = path.join(paths.nginx, 'sites-available');
	const enabled = path.join(paths.nginx, 'sites-enabled');
	if (!existsSync(`${available}/mainsail`)) {
		throw new Error('Stock mainsail configuration file not found');
	}

	const undo: (() => Promise<unknown>)[] = [];
	// Ctrl+C still ends the running command. That is an error like any other, so everything is put back.
	const ignoreSignal = () => {};
	const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
	signals.forEach((signal) => process.on(signal, ignoreSignal));

	// In the home folder, because folders can only be renamed within a file system.
	const temporary = await mkdtemp(path.join(paths.home, '.fluidd-install-'));
	const downloaded = path.join(temporary, 'new');
	const old = path.join(temporary, 'old');
	let isOldVersionLost = false;
	try {
		onProgress(`Downloading the latest release of ${version.repo}`);
		const url = `https://github.com/${version.repo}/releases/latest/download/fluidd.zip`;
		// Not `$$({ nothrow: true })`, that would forget the other options of `$$` and print the output.
		const download = await $$`wget -nv ${url} -O ${temporary}/fluidd.zip`.nothrow();
		if (download.exitCode !== 0) {
			throw new Error(
				/\b404\b/.test(download.stderr)
					? `${version.repo} has no release yet, so there is nothing to install.`
					: `Could not download ${url}: ${download.stderr.trim()}`,
			);
		}
		onStep({ name: `Downloaded ${version.name}`, status: 'success' });

		onProgress('Extracting and checking fluidd.zip');
		const extraction = await $$`unzip -q ${temporary}/fluidd.zip -d ${downloaded}`.nothrow();
		if (extraction.exitCode !== 0) {
			throw new Error(`The downloaded fluidd.zip is damaged: ${extraction.stderr.trim()}`);
		}
		const release = await readReleaseInfo(downloaded).catch(() => ({}));
		if (release.project_owner == null || !existsSync(path.join(downloaded, 'index.html'))) {
			throw new Error('The downloaded fluidd.zip does not contain a release of Fluidd.');
		}
		const releaseRepo = `${release.project_owner}/${release.project_name}`;
		if (releaseRepo.toLowerCase() !== version.repo.toLowerCase()) {
			throw new Error(`The release of ${version.repo} says that it is ${releaseRepo}. It would get the wrong updates.`);
		}
		onStep({ name: `Checked ${version.name} ${release.version}`, status: 'success' });

		onProgress('Saving the settings of Fluidd');
		const settingsFile = await saveSettings(paths.config, fluidd);
		onStep(
			settingsFile == null
				? { name: 'Fluidd has no saved settings yet', status: 'skipped' }
				: { name: `Saved the settings of Fluidd to ${settingsFile}`, status: 'success' },
		);

		if (!existsSync(theme)) {
			onProgress('Cloning RatOS fluidd theme');
			undo.push(() => rm(theme, { recursive: true, force: true }));
			await $$`git clone https://github.com/Rat-OS/fluidd-theme ${theme}`;
			onStep({ name: 'Clone RatOS fluidd theme', status: 'success' });
		}

		onProgress('Replacing the files');
		if (await isPresent(fluidd)) {
			await rename(fluidd, old);
			undo.push(async () => {
				isOldVersionLost = true;
				await rename(old, fluidd);
				isOldVersionLost = false;
			});
		}
		undo.push(() => rm(fluidd, { recursive: true, force: true }));
		await rename(downloaded, fluidd);
		onStep({ name: `Installed ${version.name} ${release.version}`, status: 'success' });

		onProgress('Updating nginx configuration');
		if (!existsSync(`${available}/fluidd`)) {
			undo.push(() => $$`sudo rm -f ${available}/fluidd`);
			await $$`sudo cp ${available}/mainsail ${available}/fluidd`;
			await $$`sudo sed -i -e 's/mainsail/fluidd/g' ${available}/fluidd`;
		}
		const wasFluiddEnabled = await isPresent(`${enabled}/fluidd`);
		const wasMainsailEnabled = await isPresent(`${enabled}/mainsail`);
		undo.push(async () => {
			if (!wasFluiddEnabled) {
				await $$`sudo rm -f ${enabled}/fluidd`;
			}
			if (wasMainsailEnabled) {
				await $$`sudo ln -sfn ${available}/mainsail ${enabled}/mainsail`;
			}
			await $$`sudo systemctl reload nginx`;
		});
		if (!wasFluiddEnabled) {
			await $$`sudo ln -s ${available}/fluidd ${enabled}/fluidd`;
		}
		await $$`sudo rm -f ${enabled}/mainsail`;
		const validation = await $$`sudo nginx -t`.nothrow();
		if (validation.exitCode !== 0) {
			throw new Error(`Nginx does not accept its configuration: ${validation.stderr.trim()}`);
		}
		await $$`sudo systemctl reload nginx`;
		onStep({ name: 'Nginx configuration updated', status: 'success' });

		onProgress('Updating moonraker configuration');
		const oldConfig = await readFile(moonrakerConfig, 'utf-8');
		undo.push(async () => {
			await writeFile(moonrakerConfig, oldConfig);
			await $$`sudo systemctl restart moonraker`;
		});
		const options = `type: web\nrepo: ${version.repo}\npath: ~/fluidd\nchannel: ${channel}\ninfo_tags:\n\tdesc: ${version.description}`;
		await writeFile(
			moonrakerConfig,
			replaceSection(
				replaceSection(oldConfig.replace(LEFTOVERS, ''), 'update_manager Fluidd', options),
				'update_manager FluiddTheme',
				THEME_OPTIONS,
			),
		);
		await $$`sudo systemctl restart moonraker`;
		onStep({ name: `Moonraker updates Fluidd from ${version.repo} (channel: ${channel})`, status: 'success' });

		return { settingsFile };
	} catch (e) {
		onProgress('Restoring the previous state');
		const problems: string[] = [];
		for (const step of undo.reverse()) {
			await step().catch((problem) => problems.push(getMessage(problem)));
		}
		const message = getMessage(e);
		if (problems.length === 0) {
			throw new Error(`${message}\nNothing was changed.`);
		}
		throw new Error(
			[
				message,
				`The previous state could not be restored completely: ${problems.join('; ')}`,
				...(isOldVersionLost ? [`The previous version of Fluidd is in ${old}`] : []),
			].join('\n'),
		);
	} finally {
		if (!isOldVersionLost) {
			await rm(temporary, { recursive: true, force: true });
		}
		signals.forEach((signal) => process.off(signal, ignoreSignal));
	}
};
