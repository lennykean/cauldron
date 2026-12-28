// Only the copy made by tools/pages opts out of the page server.
export const staticSite = !!globalThis.document?.querySelector('meta[name="cauldron-host"][content="static"]');
