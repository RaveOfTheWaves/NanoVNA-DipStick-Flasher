import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "nanovna-dipstick-flasher",
		compatibilityDate: "2026-12-01",
		domains: [
			"nanovna-dipstick.com",
			// Kept only so www has a DNS record; a zone Redirect Rule 301s it to the apex before the Worker runs.
			"www.nanovna-dipstick.com",
		],
	},
});
