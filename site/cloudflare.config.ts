// The Worker that serves heisenbench.puruvj.dev. Every page is prerendered, so the Worker mostly
// hands out static files. The adapter sets the entrypoint itself.
import { defineConfig } from 'cf/config';

export default defineConfig({
	worker: {
		name: 'heisenbench-site',
		compatibilityDate: '2026-12-16',
		domains: ['heisenbench.puruvj.dev']
	}
});
