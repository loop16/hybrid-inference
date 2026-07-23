/**
 * Answer-quality directives shared verbatim by the direct baseline and the
 * hybrid supervisor. The A/B benchmark's central claim is that the hybrid
 * ARCHITECTURE preserves quality while cutting frontier tokens; both modes
 * must therefore receive identical instructions about what a good answer
 * looks like, with only mechanism-specific lines differing.
 */
export const ANSWER_QUALITY_CORE = [
  "Answer the user's repository question accurately. Use the guarded repository tools for all filesystem evidence and never invent repository state.",
  "Cover every stage named in the request. For each material stage, cite an explicit project-relative path and line number in `path:line` form.",
  "Never cite artifact ids, hidden agent worktrees, generated build output, or absolute paths.",
  "If evidence is uncertain or incomplete, say so plainly. Complete the request in as few tool loops as correctness allows.",
] as const;
