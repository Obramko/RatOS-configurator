import { createSignal } from '@/app/_helpers/signal';
import { serverSchema } from '@/env/schema.mjs';
import { findSection } from '@/server/helpers/config-parsing';
import { Command, Argument } from 'commander';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { render } from 'ink';
import { $ } from 'zx';
import { InstallProgressUI, InstallStep } from '@/cli/components/install-progress';
import { checkChannel, FluiddVersion, fluiddVersions, installFluidd } from '@/cli/fluidd';
import { getLogger } from '@/cli/logger';
import { ensureSudo, renderError } from '@/cli/util';
import { getErrorMessage } from '@/utils/exception-handling';
import dotenv from 'dotenv';
import React from 'react';

export const frontend = (program: Command) => {
	const frontend = program.command('frontend').description('Switch between klipper frontend UIs');

	const fluidConfigFile = `/etc/nginx/sites-available/fluidd`;
	const mainsailConfigFile = `/etc/nginx/sites-available/mainsail`;

	const install = (version: FluiddVersion) => async (channel: string) => {
		try {
			checkChannel(version, channel);
		} catch (e) {
			return renderError(getErrorMessage(e), { exitCode: 2 });
		}
		await ensureSudo();

		const cmdSignal = createSignal<string | null>();
		const $$ = $({
			quiet: true,
			log(entry) {
				if (entry.kind === 'cmd') {
					cmdSignal(entry.cmd);
					getLogger().info('Running command: ' + entry.cmd);
				}
			},
		});

		const envFile = existsSync('./.env.local') ? await readFile('.env.local') : await readFile('.env');
		const environment = serverSchema.parse({ NODE_ENV: 'production', ...dotenv.parse(envFile) });
		const hostname = (await $$`tr -d " \t\n\r" < /etc/hostname`).text();
		const steps: InstallStep[] = [];
		const progress = { cmdSignal, steps, status: `Installing ${version.name}...` };
		const { rerender } = render(<InstallProgressUI {...progress} isLoading={true} />);
		try {
			const { settingsFile } = await installFluidd(version, {
				channel,
				paths: { home: `/home/${environment.USER}`, config: environment.KLIPPER_CONFIG_PATH, nginx: '/etc/nginx' },
				$$,
				onProgress: (text) => rerender(<InstallProgressUI {...progress} isLoading={true} stepText={text} />),
				onStep: (step) => steps.push(step),
			});
			cmdSignal(null);
			rerender(
				<InstallProgressUI
					{...progress}
					status={`${version.name} installed successfully!`}
					statusColor="greenBright"
					stepTextColor="white"
					stepText={[
						`Fluidd is now available at http://${hostname}.local/. Reload the page twice, the first time may still show the old version.`,
						...(settingsFile != null
							? [`Your previous settings are in ${settingsFile}. Fluidd can restore them under Settings > General.`]
							: []),
					].join('\n   ')}
					stepTextBeforeSteps={true}
				/>,
			);
		} catch (e) {
			getLogger().error(e, `Installing ${version.name} failed`);
			process.exitCode = 2; // bin/ratos runs the command again after a 1.
			cmdSignal(null);
			rerender(
				<InstallProgressUI
					{...progress}
					errors={[getErrorMessage(e)]}
					status={`Installing ${version.name} failed.`}
					statusColor="red"
				/>,
			);
		}
	};
	const channelArgument = () =>
		new Argument('[channel]', 'Release channel to use for updates through moonraker')
			.default('stable')
			.choices(['stable', 'beta']);

	frontend
		.command('fluidd')
		.addArgument(channelArgument())
		.description('Use Fluidd with the RatOS features')
		.action(install(fluiddVersions['fluidd']));

	frontend
		.command('fluidd-vanilla')
		.addArgument(channelArgument())
		.description('Use official Fluidd')
		.action(install(fluiddVersions['fluidd-vanilla']));

	frontend
		.command('fluidd-experimental')
		.addArgument(channelArgument())
		.description('Use experimental RatOS fork of Fluidd')
		.action(install(fluiddVersions['fluidd-experimental']));

	frontend
		.command('mainsail')
		.addArgument(
			new Argument('[channel]', 'Release channel to use for updates through moonraker')
				.default('stable')
				.choices(['stable', 'beta']),
		)
		.description('Use official mainsail')
		.action(async (channel) => {
			await ensureSudo();
			const cmdSignal = createSignal<string | null>();
			const $$ = $({
				quiet: true,
				log(entry) {
					entry.kind === 'cmd' && cmdSignal(entry.cmd);
				},
			});
			let warnings: string[] = [];
			let errors: string[] = [];
			const steps: InstallStep[] = [];

			const envFile = existsSync('./.env.local') ? await readFile('.env.local') : await readFile('.env');
			const environment = serverSchema.parse({ NODE_ENV: 'production', ...dotenv.parse(envFile) });
			const moonrakerConfig = environment.KLIPPER_CONFIG_PATH + '/moonraker.conf';
			let moonrakerConfigContents = await readFile(moonrakerConfig, 'utf-8');
			const mainsailOverrideSection = findSection('update_manager mainsail', moonrakerConfigContents);

			const hostname = (await $$`tr -d " \t\n\r" < /etc/hostname`).text();
			if (!existsSync(mainsailConfigFile)) {
				return renderError('Mainsail configuration file not found', { exitCode: 2 });
			}

			const { rerender } = render(
				<InstallProgressUI
					cmdSignal={cmdSignal}
					steps={steps}
					warnings={warnings}
					errors={errors}
					status="Switching to mainsail.."
				/>,
			);

			if (mainsailOverrideSection != null && mainsailOverrideSection[0].properties.channel !== channel) {
				// Remove existing mainsail update manager entries
				rerender(
					<InstallProgressUI
						cmdSignal={cmdSignal}
						steps={steps}
						warnings={warnings}
						errors={errors}
						status="Installing Mainsail..."
						isLoading={true}
						stepText="Removing existing mainsail update manager entries"
					/>,
				);
				mainsailOverrideSection.forEach((section) => {
					moonrakerConfigContents =
						moonrakerConfigContents.slice(0, section.start + 1) + moonrakerConfigContents.slice(section.end);
				});
				steps.push({ name: `Switched mainsail update manager to use ${channel} releases`, status: 'warning' });
			} else if (mainsailOverrideSection == null && channel !== 'stable') {
				// Add new mainsail update manager entry
				rerender(
					<InstallProgressUI
						cmdSignal={cmdSignal}
						steps={steps}
						warnings={warnings}
						errors={errors}
						status="Installing Mainsail..."
						isLoading={true}
						stepText="Adding moonraker entry for mainsail"
					/>,
				);
				const mainsailUpdateSection = `\n[update_manager mainsail]\nchannel: ${channel}`;
				moonrakerConfigContents += mainsailUpdateSection;
				steps.push({ name: `Mainsail update manager override added (channel: ${channel})`, status: 'success' });

				// Write moonraker configuration
				cmdSignal(null);
				rerender(
					<InstallProgressUI
						cmdSignal={cmdSignal}
						steps={steps}
						warnings={warnings}
						errors={errors}
						status="Installing Fluidd..."
						isLoading={true}
						stepText="Writing moonraker configuration.."
					/>,
				);
				await writeFile(moonrakerConfig, moonrakerConfigContents);
				cmdSignal(null);
				steps.push({ name: 'Moonraker configuration written to disk', status: 'success' });
				// Restart moonraker
				rerender(
					<InstallProgressUI
						cmdSignal={cmdSignal}
						steps={steps}
						warnings={warnings}
						errors={errors}
						status="Installing Fluidd..."
						isLoading={true}
						stepText={`Restarting moonraker`}
					/>,
				);
				await $$`sudo systemctl restart moonraker`;
				cmdSignal(null);
				steps.push({ name: 'Moonraker restarted', status: 'success' });
			}
			if (existsSync('/etc/nginx/sites-enabled/mainsail')) {
				cmdSignal(null);
				rerender(
					<InstallProgressUI
						cmdSignal={cmdSignal}
						steps={steps}
						warnings={warnings}
						errors={errors}
						status="Mainsail is enabled!"
						statusColor="greenBright"
						stepText={`Mainsail is available at http://${hostname}.local/.`}
						stepTextColor="white"
					/>,
				);
				return;
			}
			rerender(
				<InstallProgressUI
					cmdSignal={cmdSignal}
					steps={steps}
					warnings={warnings}
					errors={errors}
					status="Restoring mainsail.."
					isLoading={true}
					stepText="Restoring previous mainsail configuration..."
				/>,
			);
			await $$`sudo ln -s ${mainsailConfigFile} /etc/nginx/sites-enabled/mainsail`;
			steps.push({ name: 'Restored mainsail configuration', status: 'success' });
			if (existsSync('/etc/nginx/sites-enabled/fluidd')) {
				await $$`sudo rm /etc/nginx/sites-enabled/fluidd`;
				cmdSignal(null);
				steps.push({ name: 'Disabled fluidd configuration', status: 'success' });
			}
			const nginxValidation = await $$({ nothrow: true })`sudo nginx -t`;
			if (nginxValidation.exitCode !== 0) {
				if (nginxValidation.stderr.trim() != '') {
					// eslint-disable-next-line no-console
					getLogger().error(
						{ stderr: nginxValidation.stderr, stdout: nginxValidation.stdout },
						'nginx validation failed during fluidd installation',
					);
				}
				steps.push({ name: 'Nginx validation failed.', status: 'error' });
				if (nginxValidation.stderr.trim() != '') {
					warnings.push(nginxValidation.stderr);
				}
				if (nginxValidation.stdout.trim() != '') {
					warnings.push(nginxValidation.stdout);
				}
				rerender(
					<InstallProgressUI
						cmdSignal={cmdSignal}
						steps={steps}
						warnings={warnings}
						errors={errors}
						status="Restoring mainsail failed."
						statusColor="red"
						stepText="Restoring previous fluidd configuration..."
					/>,
				);
				await $$`sudo ln -s ${fluidConfigFile} /etc/nginx/sites-enabled/fluidd`;
				await $$`sudo rm /etc/nginx/sites-enabled/mainsail`;
				await $$`sudo systemctl reload nginx`;
				cmdSignal(null);
				steps.push({ name: 'Restored previous fluidd configuration', status: 'success' });
				rerender(
					<InstallProgressUI
						cmdSignal={cmdSignal}
						steps={steps}
						warnings={warnings}
						errors={errors}
						status="Restoring mainsail failed."
						statusColor="red"
						stepTextBeforeSteps={true}
						stepText={`Restoring mainsail failed, previous fluidd configuration has been restored. For debugging, download the debug zip at http://${hostname}.local/configure/api/debug-zip`}
						stepTextColor="white"
					/>,
				);
				return;
			}
			rerender(
				<InstallProgressUI
					cmdSignal={cmdSignal}
					steps={steps}
					warnings={warnings}
					errors={errors}
					status="Restoring mainsail..."
					isLoading={true}
					stepText="Reloading nginx"
				/>,
			);
			await $$`sudo systemctl reload nginx`;
			steps.push({ name: 'Nginx reloaded', status: 'success' });
			cmdSignal(null);
			rerender(
				<InstallProgressUI
					cmdSignal={cmdSignal}
					steps={steps}
					warnings={warnings}
					errors={errors}
					status="Mainsail restored!"
					statusColor="greenBright"
					stepTextBeforeSteps={true}
					stepText={`Mainsail is now available at http://${hostname}.local/`}
					stepTextColor="white"
				/>,
			);
			return;
		});
};
