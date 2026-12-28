import { describe, expect, it } from 'vitest';
import { replaceSection } from '@/cli/moonraker-conf';

const NEW = 'type: web\ninfo_tags:\n\tdesc: New';

describe('replacing a section of moonraker.conf', () => {
	it('adds the section at the end if there is none', () => {
		expect(replaceSection('[server]\nport: 7125\n', 'update_manager Fluidd', NEW)).toBe(
			`[server]\nport: 7125\n\n[update_manager Fluidd]\n${NEW}`,
		);
	});

	it('removes all lines of the old one, indented ones too', () => {
		const conf =
			'[server]\nport: 7125\n\n[update_manager Fluidd]\ntype: web\ninfo_tags:\n\tdesc: Old\n\n[machine]\na: b\n';

		expect(replaceSection(conf, 'update_manager Fluidd', NEW)).toBe(
			`[server]\nport: 7125\n\n\n[machine]\na: b\n\n[update_manager Fluidd]\n${NEW}`,
		);
	});

	it('keeps a section that follows without an empty line', () => {
		const conf = '[update_manager Fluidd]\ntype: web\n[update_manager mainsail]\nchannel: beta';

		expect(replaceSection(conf, 'update_manager Fluidd', NEW)).toBe(
			`[update_manager mainsail]\nchannel: beta\n[update_manager Fluidd]\n${NEW}`,
		);
	});

	it('keeps comments that follow the section', () => {
		const conf =
			'[update_manager Fluidd]\n# inside\ntype: web\n\n# [update_manager Fluidd]\n# repo: mine\n[machine]\na: b';

		expect(replaceSection(conf, 'update_manager Fluidd', NEW)).toBe(
			`\n# [update_manager Fluidd]\n# repo: mine\n[machine]\na: b\n[update_manager Fluidd]\n${NEW}`,
		);
	});

	it('removes duplicates, and does not touch sections with a similar name', () => {
		const conf = '[update_manager Fluidd]\na: 1\n[update_manager FluiddTheme]\nb: 2\n[update_manager Fluidd]\nc: 3';

		expect(replaceSection(conf, 'update_manager Fluidd', NEW)).toBe(
			`[update_manager FluiddTheme]\nb: 2\n[update_manager Fluidd]\n${NEW}`,
		);
	});

	it('changes nothing the second time', () => {
		for (const conf of ['[server]\nport: 7125', '[server]\nport: 7125\n', '']) {
			const once = replaceSection(conf, 'update_manager Fluidd', NEW);
			expect(replaceSection(once, 'update_manager Fluidd', NEW)).toBe(once);
		}
	});
});
