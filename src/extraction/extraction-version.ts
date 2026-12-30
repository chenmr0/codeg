/**
 * Extraction version
 *
 * A monotonically-increasing integer that identifies the *shape and depth* of
 * what the extractor writes into the graph. Unlike `CURRENT_SCHEMA_VERSION`
 * (which tracks the SQLite table layout and is migrated in place), this tracks
 * the EXTRACTED CONTENT — node kinds, edges, synthesizers, resolver coverage.
 *
 * When an index was built by an older engine whose `EXTRACTION_VERSION` is
 * below the running engine's, the data on disk is structurally fine but
 * *stale*: it's missing whatever a newer extractor would now produce. A schema
 * migration can't backfill that — only a re-index can. So this is the signal
 * `codegraph status` uses to recommend a re-index, and the reason `codegraph
 * upgrade` reminds users to refresh their projects.
 *
 * BUMP THIS when a release changes extraction output enough that existing
 * indexes should be rebuilt to benefit — e.g. a new language/framework
 * extractor, a new dynamic-dispatch synthesizer, a new node/edge kind, or a
 * resolver fix that materially changes which edges exist. A bug fix that
 * restores missing persisted nodes or edges is material and should bump; do
 * not bump for fixes that leave persisted extraction output unchanged,
 * CLI/UX changes, or schema-only migrations. Over-bumping
 * turns the re-index hint into noise — keep it honest (see CLAUDE.md, "Honesty
 * in the product is load-bearing").
 */
// v44: Refresh continued C macros and following declarations. Both this
// branch's v36 indexes and the original fix's v43 indexes must refresh when
// switching to this branch's extraction behavior.
// v45: Restore C macros with multiline replacement-list comments and refresh
// C++ overload edges affected by comments in source-spelled macro signatures.
// v46: Re-resolve ordinary C++ overload calls using the call's argument count.
// v47: Rebuild stored call edges after retiring ordinary C++ overload refinement.
// v48: Refresh pure-C headers previously misclassified as C++ and C++ member visibility.
// v49: Re-evaluate guarded .h declarations and C function-type aliases in existing indexes.
// v50: Refresh headers with raw strings, multiline guards, local typedefs or attributed declarations.
// v51: 1.1.4 graph pruning (default symbol/edge pruning, pruned import pseudo-nodes & file->X contains edges,
//      restored mutable global variables and AST type-ref edges, gperf table fast-skip).
// v52: Decode UTF-16 LE/BE source files transparently instead of misreading as UTF-8
//      (refreshes previously misread headers and invalidates stale timeout-skip records).
// v53: Revisit BOM-less UTF-16 headers with CJK comments that defeated v52 NUL parity.
export const EXTRACTION_VERSION = 53;
