/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/utils/trpc', () => ({
	trpc: {
		debugFileList: {
			useSuspenseQuery: () => {
				throw new Promise(() => {});
			},
		},
	},
}));
vi.mock('@/app/_hooks/navigation', () => ({
	useNavigation: () => [{ name: 'Dashboard', href: '/', current: true, icon: () => null }],
}));

import { SidebarNav } from '@/app/sidebar-nav';

// Next.js needs no import of React for JSX, vitest does.
vi.stubGlobal('React', React);
vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
afterEach(cleanup);

// The login form can't open while the frame of the page waits for an answer that needs the login.
it('does not wait for the list of files in the debug zip', () => {
	render(
		<React.Suspense fallback="waiting">
			<SidebarNav />
		</React.Suspense>,
	);

	expect(screen.queryByText('waiting')).toBeNull();
	expect(screen.getByText('Dashboard')).toBeTruthy();
});
