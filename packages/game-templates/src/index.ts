/**
 * The template format that describes games and apps. The format itself arrives
 * with the first game; the version stamp is here so a stored template can name
 * the shape it was written against.
 */
export const TEMPLATE_SCHEMA_VERSION = 1;

export * from './schema.js';
export * from './catalogue.js';
export * from './compose.js';
export * from './import-egg.js';
