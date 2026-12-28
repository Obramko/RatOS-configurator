/**
 * Put a section at the end of moonraker.conf, instead of all sections with the same name.
 *
 * A section ends at the next one. Comments and empty lines before that are kept, they usually belong to the next.
 */
export const replaceSection = (content: string, section: string, options: string) => {
	const kept: string[] = [];
	let isOldSection = false;
	let trailingLines: string[] = [];
	content.split('\n').forEach((line) => {
		const header = line.match(/^\s*\[([^\]]+)\]/)?.[1];
		if (header != null) {
			kept.push(...trailingLines);
			trailingLines = [];
			isOldSection = header.trim() === section;
		}
		if (!isOldSection) {
			kept.push(line);
		} else if (/^\s*([#;].*)?$/.test(line)) {
			trailingLines.push(line);
		} else {
			trailingLines = [];
		}
	});
	return [...kept, ...trailingLines, `[${section}]`, options].join('\n');
};
