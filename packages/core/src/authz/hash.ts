/**
 * Deterministic content hashing for TCB versioning (T1).
 *
 * `contentVersion` gives registries a stable numeric version derived from their
 * content, so a derive snapshot can pin `labels@v / roles@v / rules@v` and
 * attribute a policy decision to an exact TCB revision.
 */

export { contentVersion, fnv1a32, stableStringify } from '../stable.js';
