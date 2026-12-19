const priority = { high: 0, medium: 1, low: 2 };

export function topFixes(issues = []) {
  return issues.filter(issue => issue?.evidence && issue.fix?.trim())
    .sort((a, b) => (priority[a.severity] ?? 3) - (priority[b.severity] ?? 3))
    .slice(0, 3);
}
