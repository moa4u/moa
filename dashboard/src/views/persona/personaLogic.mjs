// Persona workspace pure logic (no Vue / no network), shared by pages
// and node --test: folder tree helpers, capability selection semantics
// (null = everything allowed), import id de-duplication, drag reorder,
// and display normalization for the world/memory sub-pages.

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function asString(value) {
  return typeof value === 'string' ? value : '';
}
function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/* ---------------------------------------------------------- folder tree */

/** Keep nodes whose name matches, plus ancestors of matching children. */
export function filterFolderTree(nodes, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return asArray(nodes);
  const walk = (list) =>
    asArray(list)
      .map((node) => ({ ...node, children: walk(node.children) }))
      .filter(
        (node) =>
          asString(node.name).toLowerCase().includes(q) || node.children.length > 0,
      );
  return walk(nodes);
}

/** Path of folder nodes from root to `folderId` (empty when not found). */
export function findFolderPath(nodes, folderId) {
  if (!folderId) return [];
  for (const node of asArray(nodes)) {
    if (node.folder_id === folderId) return [node];
    const childPath = findFolderPath(node.children, folderId);
    if (childPath.length) return [node, ...childPath];
  }
  return [];
}

export function findFolderNode(nodes, folderId) {
  const path = findFolderPath(nodes, folderId);
  return path.length ? path[path.length - 1] : null;
}

/** A folder plus every descendant id (move targets that must be banned). */
export function collectFolderAndChildrenIds(nodes, folderId) {
  const node = findFolderNode(nodes, folderId);
  if (!node) return folderId ? [folderId] : [];
  const ids = [];
  const walk = (n) => {
    ids.push(n.folder_id);
    asArray(n.children).forEach(walk);
  };
  walk(node);
  return ids;
}

/** Flatten the tree for a move-target list: [{ folder, depth }]. */
export function flattenFolders(nodes, depth = 0) {
  const rows = [];
  for (const node of asArray(nodes)) {
    rows.push({ folder: node, depth });
    rows.push(...flattenFolders(node.children, depth + 1));
  }
  return rows;
}

/* ------------------------------------------------------- capabilities */

/**
 * Toggle names in a capability field. `current === null` means "all
 * available"; the result collapses back to null when every available
 * name ends up selected. Group toggles select-all-or-clear the group,
 * single toggles flip one name.
 */
export function toggleCapabilityValue(current, availableNames, names, group = false) {
  const available = asArray(availableNames);
  const selected = current === null ? [...available] : [...asArray(current)];
  const targets = asArray(names);
  const allSelected = targets.length > 0 && targets.every((n) => selected.includes(n));
  if (group && !allSelected) {
    for (const name of targets) {
      if (!selected.includes(name)) selected.push(name);
    }
  } else {
    for (const name of targets) {
      const index = selected.indexOf(name);
      if (index === -1) selected.push(name);
      else selected.splice(index, 1);
    }
  }
  return available.length > 0 && available.every((n) => selected.includes(n))
    ? null
    : selected;
}

/** Apply a dialog selection for one group onto the current field value. */
export function applyCapabilitySelection(current, availableNames, groupNames, chosenNames) {
  const available = asArray(availableNames);
  const selected = current === null ? [...available] : [...asArray(current)];
  const group = new Set(asArray(groupNames));
  const next = selected.filter((name) => !group.has(name));
  for (const name of asArray(chosenNames)) {
    if (!next.includes(name)) next.push(name);
  }
  return available.length > 0 && available.every((n) => next.includes(n)) ? null : next;
}

export function isCapabilitySelected(current, name) {
  return current === null || (Array.isArray(current) && current.includes(name));
}

/* ------------------------------------------------------------ import */

/** Imported persona id, suffixed until free. Returns { id, renamed }. */
export function nextImportedPersonaId(existingIds, baseId) {
  const base = asString(baseId) || 'imported_persona';
  const existing = new Set(asArray(existingIds));
  if (!existing.has(base)) return { id: base, renamed: false };
  let candidate = `${base}_imported`;
  let counter = 1;
  while (existing.has(candidate)) {
    candidate = `${base}_imported_${counter}`;
    counter += 1;
  }
  return { id: candidate, renamed: true };
}

/* ------------------------------------------------- persona import files */

/** Same id normalization the backend applies (src/characters/import.ts). */
export function normalizePersonaImportId(value) {
  return asString(value)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-|-$/g, '');
}

const PERSONA_HEADING = /^#[ \t]+(.+?)[ \t]*$/;

function fileNameStem(fileName) {
  const base = asString(fileName).split(/[\\/]/).pop();
  return asString(base).replace(/\.[^./\\]*$/, '').trim();
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** SillyTavern-style card fields concatenated into one system prompt. */
function cardSections(card) {
  const sections = [
    ['Description', card.description],
    ['Personality', card.personality],
    ['Scenario', card.scenario],
    ['Example dialogues', card.mes_example],
    ['Post-history instructions', card.post_history_instructions],
  ];
  return sections
    .map(([label, value]) => {
      const text = asString(value).trim();
      return text ? `${label}:\n${text}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

/** One JSON card -> { id, name, prompt, beginDialogs }. */
function normalizePersonaCard(raw, fileName) {
  const card = isRecord(raw) ? raw : {};
  const data = isRecord(card.data) ? card.data : card;
  const name =
    firstText(data.name, card.name, data.char_name, card.char_name, data.persona_id, card.persona_id) ||
    fileNameStem(fileName);
  const explicit = firstText(data.system_prompt, card.system_prompt, data.prompt, card.prompt);
  const prompt = explicit || cardSections(data) || cardSections(card);
  const idSource = firstText(data.persona_id, card.persona_id, data.id, card.id, name);
  const dialogs = Array.isArray(data.begin_dialogs)
    ? data.begin_dialogs
    : Array.isArray(card.begin_dialogs)
      ? card.begin_dialogs
      : [];
  return {
    id: normalizePersonaImportId(idSource),
    name,
    prompt,
    beginDialogs: dialogs.filter((line) => typeof line === 'string'),
  };
}

/**
 * Parse one uploaded file:
 * - .md/.txt: first `# Name` heading is the name, the whole file is the prompt
 *   (the catalog keeps a leading heading as the stored body);
 * - .json: persona export `{persona_id, system_prompt, begin_dialogs}`,
 *   SillyTavern v1/v2 cards (`description/personality/scenario/mes_example`),
 *   or a JSON array of either.
 */
export function parsePersonaText(text, fileName = '') {
  const content = asString(text).replace(/^\uFEFF/, '').trim();
  if (!content) return { items: [], error: 'empty-file' };
  const looksJson = /\.json$/i.test(asString(fileName)) || /^[[{]/.test(content);
  if (!looksJson) {
    const heading = content
      .split(/\r?\n/)
      .map((line) => PERSONA_HEADING.exec(line))
      .find(Boolean);
    const name = (heading?.[1] ?? '').trim() || fileNameStem(fileName);
    return {
      items: [{ id: normalizePersonaImportId(name), name, prompt: content, beginDialogs: [] }],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { items: [], error: 'invalid-json' };
  }
  const records = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.items)
      ? parsed.items
      : [parsed];
  const items = records.filter(isRecord).map((card) => normalizePersonaCard(card, fileName));
  return items.length ? { items } : { items: [], error: 'invalid-json' };
}

/** Validation problems a parsed item would hit on the backend; empty = valid. */
export function personaImportIssues(item) {
  const issues = [];
  const name = asString(item?.name).trim();
  if (!name) issues.push('missing-name');
  else {
    if (name.length > 100) issues.push('name-too-long');
    if (/[\u0000-\u001f\u007f]/.test(name)) issues.push('name-invalid');
  }
  const prompt = asString(item?.prompt);
  const trimmed = prompt.trim();
  if (!trimmed) issues.push('missing-prompt');
  else if (trimmed.length < 20) issues.push('prompt-too-short');
  else if (prompt.length > 100000) issues.push('prompt-too-long');
  return issues;
}

/** Files [{ name, text }] -> preview rows (ready | error) for the import dialog. */
export function parsePersonaImportFiles(files) {
  const rows = [];
  for (const file of asArray(files)) {
    const fileName = asString(file?.name ?? file?.fileName);
    const parsed = parsePersonaText(asString(file?.text), fileName);
    if (parsed.error) {
      rows.push({
        fileName,
        name: '',
        id: '',
        promptLength: 0,
        beginDialogs: [],
        status: 'error',
        errors: [parsed.error],
        item: null,
      });
      continue;
    }
    for (const item of parsed.items) {
      const issues = personaImportIssues(item);
      rows.push({
        fileName,
        name: item.name,
        id: item.id || normalizePersonaImportId(item.name),
        promptLength: item.prompt.trim().length,
        beginDialogs: item.beginDialogs,
        status: issues.length ? 'error' : 'ready',
        errors: issues,
        item:
          issues.length
            ? null
            : {
                ...(item.id ? { id: item.id } : {}),
                name: item.name,
                prompt: item.prompt,
                ...(item.beginDialogs.length ? { begin_dialogs: item.beginDialogs } : {}),
              },
      });
    }
  }
  return rows;
}

/** Ready rows -> the `items` payload accepted by characters/import. */
export function personaImportItems(rows) {
  return asArray(rows)
    .filter((row) => row?.status === 'ready' && row.item)
    .map((row) => row.item);
}

/* ------------------------------------------------------------- reorder */

/**
 * Move `draggedId` to just before `targetId` in a mixed folder/persona
 * list and return reorder API items [{ id, type, sort_order }].
 * `items` entries: { id, type }. Returns null when nothing changes.
 */
export function reorderAfterDrop(items, draggedId, targetId) {
  const list = asArray(items).map((item) => ({ id: item.id, type: item.type }));
  const from = list.findIndex((item) => item.id === draggedId);
  const to = list.findIndex((item) => item.id === targetId);
  if (from === -1 || to === -1 || from === to) return null;
  const [moved] = list.splice(from, 1);
  const insertAt = list.findIndex((item) => item.id === targetId);
  list.splice(insertAt, 0, moved);
  return list.map((item, index) => ({ ...item, sort_order: index }));
}

/* ---------------------------------------------------- display helpers */

/** epoch seconds/ms or ISO string -> locale string, else the raw value. */
export function formatEpoch(value) {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toLocaleString();
    return value;
  }
  const n = asNumber(value) ?? (typeof value === 'string' ? asNumber(Number(value)) : null);
  if (n === null || n <= 0) return '—';
  return new Date(n < 1e12 ? n * 1000 : n).toLocaleString();
}

/** Signed decimal: 0.18 -> "+0.18", -0.25 -> "-0.25", missing -> "—". */
export function formatSigned(value) {
  const n = asNumber(value);
  if (n === null) return '—';
  const text = Number(n.toFixed(2)).toString();
  return n > 0 ? `+${text}` : text;
}

function unwrap(raw, key) {
  const row = isRecord(raw) ? raw : {};
  return isRecord(row[key]) ? row[key] : row;
}

/** Day plan payload -> { date, source, items[] } (source label is i18n). */
export function normalizeDayPlan(raw) {
  const plan = unwrap(raw, 'plan');
  return {
    date: asString(plan.date),
    source: asString(plan.source),
    items: asArray(plan.items).map((rawItem) => {
      const item = isRecord(rawItem) ? rawItem : {};
      return {
        at: asString(item.at),
        activity: asString(item.activity),
        location: asString(item.location),
        reason: asString(item.reason),
        energyCost: asNumber(item.energyCost),
      };
    }),
  };
}

function normalizeChatMessage(raw) {
  const row = isRecord(raw) ? raw : {};
  const content = asString(row.content);
  if (!content && !asString(row.role)) return null;
  return { role: asString(row.role), name: asString(row.name), content };
}

/** Memory detail (or a list row as fallback) -> structured detail. */
export function normalizeMemoryDetail(raw) {
  const detail = unwrap(raw, 'memory');
  return {
    id: asString(detail.id),
    key: asString(detail.key),
    botId: asString(detail.botId),
    channelId: asString(detail.channelId),
    userId: asString(detail.userId),
    scope: asString(detail.scope),
    createdAt: asNumber(detail.createdAt),
    textLength: asNumber(detail.textLength),
    textHash: asString(detail.textHash),
    hasEmbedding: detail.hasEmbedding === true,
    embeddingModel: asString(detail.embeddingModel),
    text: asString(detail.text),
    user: normalizeChatMessage(detail.user),
    assistant: normalizeChatMessage(detail.assistant),
  };
}
