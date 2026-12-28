import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	writeFileSync,
} from 'fs';
import JSZip from 'jszip';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { $ } from 'zx';
import { FakeMoonrakerSocket } from '@/__tests__/server/fake-moonraker-socket';
import { checkChannel, fluiddVersions as versionsByCommand, FluiddVersion, installFluidd } from '@/cli/fluidd';
import { getDebugZipFiles } from '@/pages/api/debug-zip';
import { loadEnvironment } from '@/server/helpers/utils';

// Stand-ins for the commands that need root or the network.
const COMMANDS = {
	sudo: 'exec "$@"',
	systemctl: 'echo "$*" >> "$FAKE/services"; [ ! -e "$FAKE/fail $*" ] || { echo "Job failed" >&2; exit 1; }',
	nginx: `for site in "$FAKE"/home/nginx/sites-enabled/*; do [ -e "$site" ] || { echo "$site is missing" >&2; exit 1; }; done
[ ! -e "$FAKE/fail nginx" ] || { echo "nginx: test failed" >&2; exit 1; }`,
	wget: `for argument in "$@"; do case "$previous" in -O) target=$argument;; esac; previous=$argument
case "$argument" in https://github.com/*/releases/latest/download/fluidd.zip) repo=\${argument#https://github.com/}; repo=\${repo%%/releases/*};; esac; done
[ -e "$FAKE/releases/$repo.zip" ] || { echo "ERROR 404: Not Found." >&2; exit 8; }
cp "$FAKE/releases/$repo.zip" "$target"`,
	git: '[ "$1" = clone ] && [ ! -e "$FAKE/fail git" ] && mkdir "$3" && echo "$2" > "$3/origin"',
};
const fluiddVersions: Record<string, FluiddVersion> = versionsByCommand;
const SETTINGS = { uiSettings: { general: { instanceName: 'RatOS' } }, macros: { stored: [] } };
const MOONRAKER_CONF = '[server]\nport: 7125\n\n[authorization]\nforce_logins: True\n';

describe('installing a version of Fluidd', () => {
	let moonraker: FakeMoonrakerSocket;
	let root: string;
	let paths: { home: string; config: string; nginx: string };

	const inHome = (...names: string[]) => path.join(paths.home, ...names);
	const conf = () => readFileSync(path.join(paths.config, 'moonraker.conf'), 'utf-8');
	const enabledSites = () => readdirSync(inHome('nginx', 'sites-enabled'));
	const services = () =>
		existsSync(`${root}/services`) ? readFileSync(`${root}/services`, 'utf-8').trim().split('\n') : [];
	const fail = (what: string) => writeFileSync(`${root}/fail ${what}`, '');
	const savedSettings = () => readdirSync(paths.config).filter((name) => name.startsWith('fluidd-settings'));
	const release = async (repo: string, files: Record<string, string> = {}) => {
		const zip = new JSZip();
		const [project_owner, project_name] = repo.split('/'); // eslint-disable-line camelcase
		Object.entries({
			'index.html': repo,
			'release_info.json': JSON.stringify({ project_owner, project_name, version: 'v1' }), // eslint-disable-line camelcase
			[`assets/${project_owner}.js`]: '', // eslint-disable-line camelcase
			...files,
		}).forEach(([name, content]) => zip.file(name, content));
		mkdirSync(`${root}/releases/${path.dirname(repo)}`, { recursive: true });
		writeFileSync(`${root}/releases/${repo}.zip`, await zip.generateAsync({ type: 'nodebuffer' }));
	};
	/** Everything a user could notice: files, links and their contents. */
	const snapshot = (directory = paths.home): Record<string, string> =>
		Object.assign(
			{},
			...readdirSync(directory).map((name) => {
				const file = path.join(directory, name);
				const stats = lstatSync(file);
				return stats.isSymbolicLink()
					? { [file]: `-> ${readlinkSync(file)}` }
					: stats.isDirectory()
						? { [file]: 'directory', ...snapshot(file) }
						: { [file]: readFileSync(file, 'utf-8') };
			}),
		);
	const install = (version: string, channel = 'stable') =>
		installFluidd(fluiddVersions[version], {
			channel,
			paths,
			$$: $({ quiet: true }),
			onProgress: () => {},
			onStep: () => {},
		});

	beforeEach(async () => {
		loadEnvironment();
		moonraker = new FakeMoonrakerSocket();
		await moonraker.listen();
		root = path.join(moonraker.printerData, 'fake');
		paths = { home: `${root}/home`, config: `${root}/home/printer_data/config`, nginx: `${root}/home/nginx` };
		[paths.config, `${paths.nginx}/sites-available`, `${paths.nginx}/sites-enabled`, `${root}/bin`].forEach(
			(directory) => mkdirSync(directory, { recursive: true }),
		);
		Object.entries(COMMANDS).forEach(([name, script]) =>
			writeFileSync(`${root}/bin/${name}`, `#!/bin/bash\n${script}\n`, { mode: 0o755 }),
		);
		writeFileSync(`${paths.config}/moonraker.conf`, MOONRAKER_CONF);
		writeFileSync(`${paths.nginx}/sites-available/mainsail`, 'root /home/pi/mainsail;');
		symlinkSync(`${paths.nginx}/sites-available/mainsail`, `${paths.nginx}/sites-enabled/mainsail`);
		moonraker.answers['server.database.get_item'] = { result: { namespace: 'fluidd', key: null, value: SETTINGS } };
		vi.stubEnv('PATH', `${root}/bin:${process.env.PATH}`);
		vi.stubEnv('FAKE', root);
		vi.stubEnv('KLIPPER_CONFIG_PATH', moonraker.configPath);
		await Promise.all(Object.values(fluiddVersions).map(({ repo }) => release(repo)));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		moonraker.remove();
	});

	const versions = Object.keys(fluiddVersions);
	it.each(['mainsail', ...versions].flatMap((from) => versions.map((to) => [from, to])))(
		'switches from %s to %s',
		async (from, to) => {
			if (from !== 'mainsail') {
				await install(from, 'stable');
			}
			await install(to, 'stable');

			const { repo } = fluiddVersions[to];
			expect(readFileSync(inHome('fluidd', 'index.html'), 'utf-8')).toBe(repo);
			expect(readdirSync(inHome('fluidd', 'assets'))).toEqual([`${repo.split('/')[0]}.js`]);
			expect(conf().startsWith(MOONRAKER_CONF)).toBe(true);
			expect(conf().match(/^\[update_manager Fluidd\]$/gm)).toHaveLength(1);
			expect(conf().match(/^\[update_manager FluiddTheme\]$/gm)).toHaveLength(1);
			expect(conf().match(/^repo: .*$/gm)).toEqual([`repo: ${repo}`]);
			expect(conf().match(/^\tdesc: .*$/gm)).toHaveLength(2);
			expect(conf()).toContain(
				`path: ~/fluidd\nchannel: stable\ninfo_tags:\n\tdesc: ${fluiddVersions[to].description}\n`,
			);
			expect(existsSync(path.join(paths.config, '.fluidd-theme', 'origin'))).toBe(true);
			expect(enabledSites()).toEqual(['fluidd']);
			expect(readFileSync(`${paths.nginx}/sites-enabled/fluidd`, 'utf-8')).toBe('root /home/pi/fluidd;');
			expect(services().slice(-2)).toEqual(['reload nginx', 'restart moonraker']);
			expect(readdirSync(paths.home).sort()).toEqual(['fluidd', 'nginx', 'printer_data']);
		},
	);

	it('lets nginx read the files', async () => {
		await install('fluidd');

		expect(lstatSync(inHome('fluidd')).mode & 0o005).toBe(0o005);
	});

	it('uses the beta channel for updates', async () => {
		await install('fluidd-vanilla', 'beta');

		expect(conf()).toContain('repo: fluidd-core/fluidd\npath: ~/fluidd\nchannel: beta\n');
	});

	it('knows which versions have a beta channel', () => {
		expect(() => checkChannel(fluiddVersions['fluidd'], 'beta')).toThrow('no beta');
		expect(() => checkChannel(fluiddVersions['fluidd'], 'stable')).not.toThrow();
		expect(() => checkChannel(fluiddVersions['fluidd-vanilla'], 'beta')).not.toThrow();
		expect(() => checkChannel(fluiddVersions['fluidd-experimental'], 'beta')).not.toThrow();
	});

	it.each(['', '\n'])(
		'removes what RatOS leaves in moonraker.conf when it installs its fork twice',
		async (lineBreak) => {
			const leftovers =
				'\tdesc: Experimental: Fluidd Web Interface (RatOS Fork)\tdesc: Experimental: RatOS Fluidd Theme';
			writeFileSync(`${paths.config}/moonraker.conf`, MOONRAKER_CONF.trimEnd() + lineBreak + leftovers);

			await install('fluidd-experimental');
			await install('fluidd-experimental');

			expect(conf().startsWith(`${MOONRAKER_CONF}[update_manager Fluidd]\n`)).toBe(true);
			expect(conf().match(/desc: .*$/gm)).toEqual([
				'desc: Experimental: Fluidd Web Interface (RatOS Fork)',
				'desc: Experimental: RatOS Fluidd Theme',
			]);
		},
	);

	it('repairs a link to a missing nginx configuration', async () => {
		symlinkSync(`${paths.nginx}/sites-available/fluidd`, `${paths.nginx}/sites-enabled/fluidd`);

		await install('fluidd');

		expect(enabledSites()).toEqual(['fluidd']);
		expect(readFileSync(`${paths.nginx}/sites-enabled/fluidd`, 'utf-8')).toBe('root /home/pi/fluidd;');
	});

	describe('the saved settings', () => {
		it("are saved in the format of Fluidd's own backups, and only read", async () => {
			await install('fluidd-vanilla');
			const { settingsFile } = await install('fluidd');

			expect(path.dirname(settingsFile!)).toBe(paths.config);
			expect(JSON.parse(readFileSync(settingsFile!, 'utf-8'))).toEqual({
				meta: { app: 'Fluidd', version: 'v1', type: 'settings-backup' },
				data: SETTINGS,
			});
			expect(new Set(moonraker.requests.map(({ method }) => method))).toEqual(new Set(['server.database.get_item']));
			expect(moonraker.requests[0].params).toEqual({ namespace: 'fluidd' });
		});

		it('do not end up in the debug zip', async () => {
			const { settingsFile } = await install('fluidd');
			vi.stubEnv('KLIPPER_CONFIG_PATH', paths.config);

			const files = (await getDebugZipFiles()).map((file) => path.basename(file.orgPath));

			expect(files).toContain('moonraker.conf');
			expect(files).not.toContain(path.basename(settingsFile!));
		});

		it('need no file if there are none', async () => {
			moonraker.answers['server.database.get_item'] = {
				error: { code: 404, message: "Namespace 'fluidd' not found" },
			};

			expect((await install('fluidd')).settingsFile).toBeNull();
			expect(savedSettings()).toEqual([]);
			expect(existsSync(inHome('fluidd'))).toBe(true);
		});
	});

	describe('changes nothing', () => {
		let before: Record<string, string>;
		beforeEach(async () => {
			await install('fluidd-experimental');
			savedSettings().forEach((name) => writeFileSync(path.join(paths.config, name), ''));
			before = snapshot();
		});
		/** The settings are saved before anything else is changed, and that file may stay. */
		const expectNoChange = () => {
			const after = snapshot();
			savedSettings().forEach((name) => {
				delete after[path.join(paths.config, name)];
				delete before[path.join(paths.config, name)];
			});
			expect(after).toEqual(before);
		};

		it('if there is no release', async () => {
			await $`rm ${root}/releases/Obramko/fluidd.zip`;

			await expect(install('fluidd')).rejects.toThrow('Obramko/fluidd has no release yet');
			expectNoChange();
		});

		it('if the download is damaged', async () => {
			writeFileSync(`${root}/releases/Obramko/fluidd.zip`, 'not a zip');

			await expect(install('fluidd')).rejects.toThrow('fluidd.zip');
			expectNoChange();
		});

		it("if the download is a build of another repository, because Moonraker's updates would come from there", async () => {
			await release('Obramko/fluidd', {
				'release_info.json': '{"project_owner":"fluidd-core","project_name":"fluidd","version":"v1"}',
			});

			await expect(install('fluidd')).rejects.toThrow('fluidd-core/fluidd');
			expectNoChange();
		});

		it('if the download is not Fluidd', async () => {
			await release('Obramko/fluidd', { 'release_info.json': '{}' });

			await expect(install('fluidd')).rejects.toThrow('fluidd.zip');
			expectNoChange();
		});

		it('if the settings can not be saved', async () => {
			moonraker.answers['server.database.get_item'] = { error: { code: 500, message: 'Database is broken' } };

			await expect(install('fluidd')).rejects.toThrow('Database is broken');
			expectNoChange();
		});

		it('if the theme can not be downloaded', async () => {
			await $`rm -r ${paths.config}/.fluidd-theme`;
			before = snapshot();
			fail('git');

			await expect(install('fluidd')).rejects.toThrow();
			expectNoChange();
		});

		it.each(['nginx', 'reload nginx', 'restart moonraker'])('if "%s" fails', async (command) => {
			fail(command);

			await expect(install('fluidd')).rejects.toThrow();
			expectNoChange();
		});
	});

	it('goes back to mainsail if nginx does not accept the first installation', async () => {
		const before = snapshot();
		fail('nginx');

		await expect(install('fluidd')).rejects.toThrow('nginx: test failed');

		const after = snapshot();
		savedSettings().forEach((name) => delete after[path.join(paths.config, name)]);
		expect(after).toEqual(before);
		expect(services()).toEqual(['reload nginx']);
	});

	it('says where the old version is if it can not be restored', async () => {
		await install('fluidd-experimental');
		// Something else creates the folder again while the old version is put back.
		writeFileSync(
			`${root}/bin/systemctl`,
			`#!/bin/bash\n[ "$*" != "restart moonraker" ] || { rm -rf ${inHome('fluidd')}; touch ${inHome('fluidd')}; chmod 555 ${paths.home}; exit 1; }\n`,
		);

		const error: Error = await install('fluidd').then(
			() => new Error('no error'),
			(e) => e,
		);
		await $`chmod 755 ${paths.home}`;

		const old = error.message.match(/(\/\S+\/old)/)?.[1];
		expect(readFileSync(path.join(old!, 'index.html'), 'utf-8')).toBe('Rat-OS/fluidd');
	});

	it('reports what the failed command said, without the internals of the shell', async () => {
		fail('restart moonraker');

		await expect(install('fluidd')).rejects.toThrow(
			/^Job failed\nThe previous state could not be restored completely: Job failed$/,
		);
	});

	it('keeps the output of its commands off the screen', async () => {
		writeFileSync(`${root}/bin/nginx`, '#!/bin/bash\necho "syntax is ok" >&2\n', { mode: 0o755 });
		const originalLog = $.log;
		const log = vi.fn<Parameters<typeof $.log>, void>();
		$.log = log;

		await install('fluidd').finally(() => ($.log = originalLog));

		expect(log).toHaveBeenCalled();
		expect(log.mock.calls.filter(([entry]) => entry.verbose)).toEqual([]);
	});

	it('needs the nginx configuration of mainsail', async () => {
		await $`rm ${paths.nginx}/sites-available/mainsail`;

		await expect(install('fluidd')).rejects.toThrow('Stock mainsail configuration file not found');
		expect(existsSync(inHome('fluidd'))).toBe(false);
	});
});
