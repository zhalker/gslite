// The Engram release a bundled Gentle Shell prefix carried under
// `runtime/engram-<version>/`. The standalone installer that downloaded it, its
// pinned Node, pnpm and Go archives and their verified-download helpers were
// retired with the launcher; only this version stays, because
// lib/gentle-ai-binary.ts still derives the prefix's Engram path from it when
// gentle-pi runs inside an existing bundled prefix.
/** The Engram version a bundled prefix publishes under runtime/. */
export const engramPinVersion = "3.7.2";
