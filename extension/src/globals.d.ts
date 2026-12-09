/**
 * True only in the bundles of the AMO listed build (scripts/build.ts, ADR 0032): Mozilla's policy
 * forbids an add-on to run code it did not ship, so those bundles have no `page.evaluate` at all.
 */
declare const __AMO_LISTED__: boolean;
