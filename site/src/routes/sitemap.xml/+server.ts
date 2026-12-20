import { docs } from '#lib/docs.server.ts';

export const prerender = true;
export const GET = docs.emit.sitemap();
