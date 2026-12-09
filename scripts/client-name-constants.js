// Shared, environment-agnostic constants for client-name resolution.
// Kept free of any Node/browser-only imports so it can be imported both from
// build scripts and from the client bundle.
export const DEFAULT_CLIENT_NAME = 'Phanpy';
export const MAX_CLIENT_NAME_BYTES = 128;
