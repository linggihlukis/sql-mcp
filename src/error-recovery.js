// Pure helpers for query error recovery. The manager owns the catalog lookups; this module ranks
// names and formats the suffix within a byte budget so a recovery message can never grow with a
// wide schema.

export const RECOVERY_MAX_BYTES = 1500;
export const RECOVERY_MAX_COLUMNS = 50;
export const RECOVERY_MAX_SIMILAR_OBJECTS = 10;
export const RECOVERY_MAX_PATTERN_MATCHES = 10;

function editDistance(left, right) {
  if (left === right) return 0;
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const above = previous[j];
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return previous[right.length];
}

/** Case-insensitive closeness ranking; exact name, prefix, and near spellings come first. */
export function rankSimilarNames(target, names, limit = RECOVERY_MAX_SIMILAR_OBJECTS) {
  const goal = String(target).toLowerCase();
  const unique = [...new Set(names.filter((name) => typeof name === 'string' && name !== ''))];
  return unique
    .map((name) => ({ name, distance: editDistance(goal, name.toLowerCase()) }))
    .sort((left, right) => left.distance - right.distance || left.name.localeCompare(right.name))
    .slice(0, limit)
    .map((entry) => entry.name);
}

function orderColumns(missing, columns) {
  const unique = [...new Set(columns.filter((column) => typeof column === 'string' && column !== ''))];
  return rankSimilarNames(missing, unique, unique.length);
}

export function formatSimilarObjects(
  schema,
  names,
  { maxBytes = RECOVERY_MAX_BYTES, limit = RECOVERY_MAX_SIMILAR_OBJECTS } = {},
) {
  const unique = [...new Set(names.filter((name) => typeof name === 'string' && name !== ''))];
  if (unique.length === 0) return null;
  const total = unique.length;
  let kept = unique.slice(0, limit);
  const build = (current) => {
    const omitted = total - current.length;
    return `Similar tables or views in ${schema}: ${current.join(', ')}${omitted > 0 ? ` (+${omitted} more)` : ''}. Use list_tables to see all objects.`;
  };
  let text = build(kept);
  while (kept.length > 0 && Buffer.byteLength(text, 'utf8') > maxBytes) {
    kept = kept.slice(0, -1);
    text = kept.length > 0 ? build(kept) : null;
  }
  return text;
}

export function formatColumnRecovery(
  groups,
  missing,
  { maxBytes = RECOVERY_MAX_BYTES, maxColumns = RECOVERY_MAX_COLUMNS } = {},
) {
  const ordered = groups
    .map((group) => ({
      schema: group.schema,
      table: group.table,
      columns: orderColumns(missing, group.columns),
    }))
    .filter((group) => group.columns.length > 0);
  if (ordered.length === 0) return null;
  const total = ordered.reduce((sum, group) => sum + group.columns.length, 0);
  const perTable = Math.max(1, Math.ceil(maxColumns / ordered.length));
  const counts = ordered.map((group) => Math.min(group.columns.length, perTable));
  let keptTotal = counts.reduce((sum, count) => sum + count, 0);
  for (let index = counts.length - 1; keptTotal > maxColumns && index >= 0; index -= 1) {
    const cut = Math.min(counts[index], keptTotal - maxColumns);
    counts[index] -= cut;
    keptTotal -= cut;
  }
  const render = (current) => {
    const sections = [];
    let kept = 0;
    ordered.forEach((group, index) => {
      const take = current[index];
      if (take <= 0) return;
      kept += take;
      sections.push(
        `Available columns for ${group.schema}.${group.table}: ${group.columns.slice(0, take).join(', ')}.`,
      );
    });
    if (sections.length === 0) return null;
    const omitted = total - kept;
    return `${sections.join(' ')}${omitted > 0 ? ` (+${omitted} more)` : ''}`;
  };
  let text = render(counts);
  while (text && Buffer.byteLength(text, 'utf8') > maxBytes) {
    let index = counts.length - 1;
    while (index >= 0 && counts[index] === 0) index -= 1;
    if (index < 0) return null;
    counts[index] -= 1;
    text = render(counts);
  }
  return text;
}

export function formatPatternMatches(
  missing,
  matches,
  { maxBytes = RECOVERY_MAX_BYTES, limit = RECOVERY_MAX_PATTERN_MATCHES } = {},
) {
  const seen = new Set();
  const labels = [];
  for (const match of matches) {
    if (!match?.table || !match?.column) continue;
    const label = `${match.table}.${match.column}`;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(label);
  }
  if (labels.length === 0) return null;
  const total = labels.length;
  let kept = labels.slice(0, limit);
  const build = (current) =>
    `Columns matching "${missing}": ${current.join(', ')}${total > current.length ? ` (+${total - current.length} more)` : ''}.`;
  let text = build(kept);
  while (kept.length > 0 && Buffer.byteLength(text, 'utf8') > maxBytes) {
    kept = kept.slice(0, -1);
    text = kept.length > 0 ? build(kept) : null;
  }
  return text;
}
