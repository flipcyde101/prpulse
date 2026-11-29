/**
 * Terminal output formatting helpers.
 */

/**
 * Format PR records as an aligned table with PR #, repo, classification, local path, and URL.
 */
export function formatPrTable(prs) {
  if (!prs || prs.length === 0) {
    return 'No matching pull requests found. Run `prpulse sync` to fetch open PRs.';
  }

  const headers = ['PR', 'REPO', 'CLASSIFICATION', 'LAB TESTS', 'EVIDENCE', 'CHECKOUT MATCH', 'LOCAL PATH', 'URL'];
  const rows = prs.map((pr) => [
    `#${pr.number}`,
    pr.repo,
    pr.classification,
    (pr.labReceipts || []).filter((receipt) => receipt.latestForScope)
      .map((receipt) => receipt.testStatus).join(', ') || '-',
    pr.checksComplete && pr.reviewThreadsComplete && !pr.evidenceIssues?.length ? 'complete' : 'partial/unknown',
    pr.checkoutMatch || '-',
    pr.localPath || '-',
    pr.url,
  ]);

  const widths = headers.map((header, i) =>
    Math.max(header.length, ...rows.map((r) => String(r[i]).length))
  );

  const formatRow = (cols) =>
    cols.map((col, i) => String(col).padEnd(widths[i])).join('  ').trimEnd();

  const separator = widths.map((w) => '-'.repeat(w)).join('  ');

  return [
    `Cached snapshot: ${prs[0].syncedAt || 'sync time unknown'} (not live; refresh with prpulse sync).`,
    formatRow(headers),
    separator,
    ...rows.map(formatRow),
  ].join('\n');
}

/**
 * Format sync summary for stdout.
 */
export function formatSyncSummary(result) {
  const breakdown = Object.entries(result.countsByClassification)
    .map(([key, count]) => `${key}=${count}`)
    .join(', ');

  const parts = [
    `Synced ${result.syncedCount} open PR(s) across ${result.checkoutsFound} local checkout(s).`,
  ];
  if (breakdown) {
    parts.push(`Classifications: ${breakdown}`);
  }
  if (result.partialCount > 0) {
    parts.push(`Warning: ${result.partialCount} PR(s) have incomplete evidence.`);
  }
  if (result.searchLimitReached) {
    parts.push('Warning: GitHub search limit reached; more open PRs may exist.');
  }
  if (result.skippedClosedCount > 0) {
    parts.push(`Skipped ${result.skippedClosedCount} PR(s) no longer open at detail fetch.`);
  }
  return parts.join('\n');
}
