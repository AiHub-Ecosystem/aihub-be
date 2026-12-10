/**
 * Guide sections that document a `/v2` flow. The migration sections are the
 * headings reviewers audit for hidden `/v1` calls; endpoint tables and other
 * historical references are not flow dependencies.
 */
export function v2GuideSections(guide: string): string[] {
  return guide
    .split(/\n(?=##{2,3} )/u)
    .filter(
      (section) =>
        /^#{2,3} .*`\/v2`/u.test(section) ||
        /^#{2,3} .*Async .*grading jobs/iu.test(section),
    );
}

/**
 * Whether a guide section states when, or whether, its `/v1` reference ends.
 */
export function statesMigrationEnd(section: string): boolean {
  return /sunset|retire[sd]?|end date|instead|do not use|no direct successor/iu.test(
    section,
  );
}
