// The engine's version, read from the package one folder up at build time.
import pkg from '../../../package.json' with { type: 'json' };

export const version: string = pkg.version;
