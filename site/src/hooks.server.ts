import { sequence } from '@sveltejs/kit/hooks';
import * as ogygia from 'ogygia/server';

// @why ogygia writes every doc title as the page, an em dash, then the site, with the dash fixed in its source, and the
// owner's writing rule has no em dashes, so the dash becomes a middle dot on the way out. Only the
// <title> element is touched, never page text.
const noDash: Parameters<typeof sequence>[0] = ({ event, resolve }) =>
	resolve(event, {
		transformPageChunk: ({ html }) =>
			html.replace(
				/<title>([^<]*)<\/title>/,
				(_, t: string) => `<title>${t.replace(' \u2014 ', ' \u00b7 ')}</title>`
			)
	});

export const handle = sequence(ogygia.handle(), noDash);
