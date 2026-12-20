export interface FolderNode {
  folder_id: string;
  name: string;
  parent_id?: string | null;
  description?: string | null;
  sort_order?: number;
  children?: FolderNode[];
  [key: string]: unknown;
}
export function filterFolderTree(nodes: FolderNode[], query: string): FolderNode[];
export function findFolderPath(nodes: FolderNode[], folderId: string | null): FolderNode[];
export function findFolderNode(
  nodes: FolderNode[],
  folderId: string | null,
): FolderNode | null;
export function collectFolderAndChildrenIds(
  nodes: FolderNode[],
  folderId: string,
): string[];
export function flattenFolders(
  nodes: FolderNode[],
  depth?: number,
): Array<{ folder: FolderNode; depth: number }>;
export function toggleCapabilityValue(
  current: string[] | null,
  availableNames: string[],
  names: string[],
  group?: boolean,
): string[] | null;
export function applyCapabilitySelection(
  current: string[] | null,
  availableNames: string[],
  groupNames: string[],
  chosenNames: string[],
): string[] | null;
export function isCapabilitySelected(current: string[] | null, name: string): boolean;
export function nextImportedPersonaId(
  existingIds: string[],
  baseId: string,
): { id: string; renamed: boolean };
export interface ParsedPersonaItem {
  id: string;
  name: string;
  prompt: string;
  beginDialogs: string[];
}
export interface PersonaImportPayloadItem {
  id?: string;
  name: string;
  prompt: string;
  begin_dialogs?: string[];
}
export interface PersonaImportRow {
  fileName: string;
  name: string;
  id: string;
  promptLength: number;
  beginDialogs: string[];
  status: 'ready' | 'error';
  errors: string[];
  item: PersonaImportPayloadItem | null;
}
export function normalizePersonaImportId(value: unknown): string;
export function parsePersonaText(
  text: string,
  fileName?: string,
): { items: ParsedPersonaItem[]; error?: string };
export function personaImportIssues(
  item: ParsedPersonaItem | null,
): string[];
export function parsePersonaImportFiles(
  files: Array<{ name?: string; fileName?: string; text?: string }>,
): PersonaImportRow[];
export function personaImportItems(rows: PersonaImportRow[]): PersonaImportPayloadItem[];
export function reorderAfterDrop(
  items: Array<{ id: string; type: 'persona' | 'folder' }>,
  draggedId: string,
  targetId: string,
): Array<{ id: string; type: 'persona' | 'folder'; sort_order: number }> | null;
export function formatEpoch(value: unknown): string;
export function formatSigned(value: unknown): string;
export interface DayPlan {
  date: string;
  source: string;
  items: Array<{
    at: string;
    activity: string;
    location: string;
    reason: string;
    energyCost: number | null;
  }>;
}
export function normalizeDayPlan(raw: unknown): DayPlan;
export interface MemoryDetail {
  id: string;
  key: string;
  botId: string;
  channelId: string;
  userId: string;
  scope: string;
  createdAt: number | null;
  textLength: number | null;
  textHash: string;
  hasEmbedding: boolean;
  embeddingModel: string;
  text: string;
  user: { role: string; name: string; content: string } | null;
  assistant: { role: string; name: string; content: string } | null;
}
export function normalizeMemoryDetail(raw: unknown): MemoryDetail;
