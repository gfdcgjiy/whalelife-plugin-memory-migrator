/*! 迁忆 memory-migrator · 文件解析与格式适配。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 *
 * 所有解析都是只读、纯数据：不执行脚本、不请求网络、不解析 HTML 宏。
 */

import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_MEMORIES_PER_IMPORT = 5000;
export const MAX_MEMORY_TEXT = 6000;
export const MAX_PROMPT_BYTES = 32768;
export const MAX_PERSONA_NAME = 100;

export type MemoryKind = "memory" | "dialogue" | "diary" | "fact" | "note" | "profile";

export type ParsedMemory = {
  text: string;
  title?: string;
  kind: MemoryKind;
  tags: string[];
  importance: number;
  createdAt?: string;
  occurredAt?: string;
  sourceSession?: string;
  sourcePersona?: string;
  sourceId?: string;
  truncated?: boolean;
};

export type ParsedPersona = { name: string; prompt: string };

export type ParsedImport = {
  format: string;
  formatLabel: string;
  fileName: string;
  bytesHash: string;
  persona?: ParsedPersona;
  memories: ParsedMemory[];
  warnings: string[];
};

class ParseError extends Error {}

function fail(message: string): never {
  throw new ParseError(message);
}

function wellFormed(value: string): string {
  const fn = (value as any).toWellFormed;
  return typeof fn === "function" ? fn.call(value) : value.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

export function cleanText(value: unknown): string {
  if (typeof value !== "string") return "";
  return wellFormed(value)
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
}

function cleanInline(value: string, max = 120): string {
  return wellFormed(value).replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}

function clip(value: string, max: number): { text: string; truncated: boolean } {
  const points = Array.from(value);
  if (points.length <= max) return { text: value, truncated: false };
  return { text: points.slice(0, max - 1).join("") + "…", truncated: true };
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim() ? value : "";
}

function pickText(obj: Record<string, any>, keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function normalizeName(value: string, fallback: string): string {
  const name = cleanInline(value, MAX_PERSONA_NAME);
  if (!name) return fallback;
  return name.slice(0, MAX_PERSONA_NAME);
}

function normalizePrompt(value: string): string {
  const prompt = cleanText(value);
  if (!prompt) fail("人格提示词为空。");
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes > MAX_PROMPT_BYTES) fail(`人格提示词超过 WhaleLife 的 32 KiB 上限（当前约 ${Math.ceil(bytes / 1024)} KiB），请精简后再导入。`);
  return prompt;
}

export function normalizeImportance(value: unknown): number {
  let number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : 0.5;
  if (!Number.isFinite(number)) number = 0.5;
  if (number > 1 && number <= 10) number /= 10;
  if (number > 10) number = 1;
  if (number < 0) number = 0;
  return Math.round(number * 1000) / 1000;
}

function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : NaN;
    if (!Number.isFinite(ms)) return undefined;
    const date = new Date(ms);
    return date.getUTCFullYear() >= 1990 && date.getUTCFullYear() <= 2100 ? date.toISOString() : undefined;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const raw = value.trim();
  if (/^\d{10}$/.test(raw) || /^\d{13}$/.test(raw)) return normalizeTimestamp(Number(raw));
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return undefined;
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  return year >= 1990 && year <= 2100 ? date.toISOString() : undefined;
}

export function normalizeKind(value: unknown, title = "", text = ""): MemoryKind {
  const raw = cleanInline(String(value ?? ""), 40).toLowerCase();
  if (/diary|日记|日志/.test(raw)) return "diary";
  if (/fact|事实|认知|偏好|preference/.test(raw)) return "fact";
  if (/dialog|conversation|chat|对话|聊天|消息/.test(raw)) return "dialogue";
  if (/note|笔记|备忘|摘录/.test(raw)) return "note";
  if (/profile|人物|档案|画像|persona/.test(raw)) return "profile";
  if (/memory|记忆|经历|event|episode/.test(raw) && raw) return "memory";
  const hint = `${title}\n${text.slice(0, 200)}`;
  if (/日记|diary/i.test(hint)) return "diary";
  if (/^#\s*对话|聊天记录|对话记录/i.test(title) || /^(用户|User)[：:].*\n(助手|Assistant|AI)[：:]/i.test(text)) return "dialogue";
  if (/事实|偏好|喜欢|忌口/.test(hint) && title) return "fact";
  return "memory";
}

function tagsFrom(raw: any, metadata?: any): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (item: unknown) => {
    if (typeof item !== "string") return;
    const tag = cleanInline(item, 30);
    if (!tag) return;
    const key = tag.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(tag);
  };
  for (const source of [raw, metadata]) {
    if (!source || typeof source !== "object") continue;
    for (const key of ["tags", "topics", "keywords", "labels"]) {
      const value = source[key];
      if (Array.isArray(value)) value.forEach(add);
      else if (typeof value === "string") value.split(/[,，、]/).forEach(add);
      if (result.length >= 12) break;
    }
    if (result.length >= 12) break;
  }
  return result.slice(0, 12);
}

function looksLikeMessages(value: unknown): value is any[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 200000 && value.every((item) =>
    typeof item === "string" || (item && typeof item === "object" && anyText(item, ["content", "text", "message", "value"]) &&
      (typeof item === "object" && ("role" in item || "sender" in item || "speaker" in item))));
}

function anyText(obj: any, keys: string[]): boolean {
  return !!obj && typeof obj === "object" && keys.some((key) => typeof obj[key] === "string" && obj[key].trim());
}

function roleLabel(role: string): string {
  const lower = role.toLowerCase();
  if (["user", "human", "customer", "主人", "用户"].includes(lower)) return "用户";
  if (["assistant", "ai", "bot", "model", "助手", "机器人"].includes(lower)) return "助手";
  if (["system", "系统"].includes(lower)) return "系统";
  return role ? role.slice(0, 12) : "用户";
}

export function digestMessages(value: unknown, max = 2400): string {
  let messages: unknown[] = [];
  if (Array.isArray(value)) messages = value;
  else if (value && typeof value === "object") {
    const obj = value as any;
    if (Array.isArray(obj.messages)) messages = obj.messages;
    else if (Array.isArray(obj.conversation)) messages = obj.conversation;
    else if (Array.isArray(obj.dialogue)) messages = obj.dialogue;
    else if (Array.isArray(obj.source_messages)) messages = obj.source_messages;
  }
  const lines: string[] = [];
  for (const item of messages) {
    if (typeof item === "string") {
      const content = cleanText(item);
      if (content) lines.push("用户：" + content);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const msg = item as any;
    const content = cleanText(pickText(msg, ["content", "text", "message", "value"]));
    if (!content) continue;
    const role = roleLabel(cleanInline(String(msg.role ?? msg.sender ?? msg.speaker ?? "user"), 20));
    lines.push(`${role}：${content}`);
  }
  if (!lines.length) return "";
  return clip(lines.join("\n"), max).text;
}

function normalizeMemory(raw: unknown, index: number, warnings: string[], context?: { sessionId?: string; title?: string; kindHint?: string }): ParsedMemory | null {
  let source: Record<string, any>;
  if (typeof raw === "string") source = { content: raw };
  else if (raw && typeof raw === "object" && !Array.isArray(raw)) source = raw as Record<string, any>;
  else return null;
  const metadata = source.metadata && typeof source.metadata === "object" && !Array.isArray(source.metadata) ? source.metadata : {};
  let text = cleanText(pickText(source, ["content", "text", "summary", "memory", "value", "note", "body", "description"]));
  if (!text) {
    const digestSource = source.source_messages ?? source.messages ?? source.conversation ?? source.dialogue ?? source.dialog;
    if (digestSource) text = digestMessages(digestSource);
  }
  if (!text) {
    const user = pickText(source, ["user", "human", "query", "input", "question"]);
    const assistant = pickText(source, ["assistant", "ai", "bot", "response", "output", "answer"]);
    if (user && assistant) text = `用户：${cleanText(user)}\n助手：${cleanText(assistant)}`;
  }
  if (!text && Array.isArray(source.messages) && looksLikeMessages(source.messages)) text = digestMessages(source.messages);
  if (!text) {
    warnings.push(`第 ${index + 1} 条缺少可读文本，已跳过。`);
    return null;
  }
  const clipped = clip(text, MAX_MEMORY_TEXT);
  if (clipped.truncated) warnings.push(`第 ${index + 1} 条超过 ${MAX_MEMORY_TEXT} 字，已截断。`);
  text = clipped.text;
  const titleRaw = pickText(source, ["title", "subject", "headline"]) || (context?.title ?? "");
  const titleClip = titleRaw ? clip(cleanInline(titleRaw, 120), 80) : null;
  const importance = normalizeImportance(source.importance ?? source.weight ?? source.score ?? metadata.importance);
  const createdRaw = source.createdAt ?? source.created_at ?? source.storage_created_at ?? source.date ?? source.created ?? metadata.created_at ?? metadata.createdAt;
  const occurredRaw = source.occurredAt ?? source.occurred_at ?? source.happened_at ?? metadata.occurred_at ?? metadata.occurredAt;
  const createdAt = normalizeTimestamp(createdRaw);
  const occurredAt = normalizeTimestamp(occurredRaw) ?? (source.date || source.time || source.timestamp ? normalizeTimestamp(source.date ?? source.time ?? source.timestamp) : undefined);
  const sessionRaw = source.sessionId ?? source.session_id ?? source.session ?? metadata.session_id ?? metadata.sessionId ?? context?.sessionId;
  const personaRaw = source.personaId ?? source.persona_id ?? source.persona ?? metadata.persona_id ?? metadata.personaId;
  const sourceIdRaw = source.original_id ?? source.originalId ?? source.id ?? metadata.imported_from_id ?? metadata.original_id;
  const kind = normalizeKind(source.kind ?? source.type ?? source.memory_type ?? source.memoryType ?? source.category ?? metadata.memory_type ?? context?.kindHint, titleClip?.text ?? "", text) as MemoryKind;
  const memory: ParsedMemory = {
    text,
    ...(titleClip?.text ? { title: titleClip.text } : {}),
    kind,
    tags: tagsFrom(source, metadata),
    importance,
    ...(createdAt ? { createdAt } : {}),
    ...(occurredAt ? { occurredAt } : {}),
    ...(typeof sessionRaw === "string" || typeof sessionRaw === "number" ? { sourceSession: clip(String(sessionRaw), 120).text } : {}),
    ...(typeof personaRaw === "string" || typeof personaRaw === "number" ? { sourcePersona: clip(String(personaRaw), 80).text } : {}),
    ...(typeof sourceIdRaw === "string" || typeof sourceIdRaw === "number" ? { sourceId: clip(String(sourceIdRaw), 80).text } : {}),
    ...(clipped.truncated ? { truncated: true } : {}),
  };
  return memory;
}

function addMemories(out: ParsedMemory[], rawEntries: unknown[], warnings: string[], max = MAX_MEMORIES_PER_IMPORT, context?: { sessionId?: string; title?: string; kindHint?: string }): void {
  for (let i = 0; i < rawEntries.length; i++) {
    if (out.length >= max) {
      warnings.push(`超过单次导入上限 ${max} 条，其余内容已忽略。`);
      break;
    }
    const memory = normalizeMemory(rawEntries[i], i, warnings, context);
    if (memory) out.push(memory);
  }
}

function entryList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const result: unknown[] = [];
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === "string") result.push({ sourceId: key, content: item });
      else if (item && typeof item === "object" && !Array.isArray(item)) result.push({ sourceId: key, ...(item as any) });
    }
    return result;
  }
  return [];
}

function addConversations(out: ParsedMemory[], value: unknown, warnings: string[], context?: { sessionId?: string; title?: string }): boolean {
  let handled = false;
  if (looksLikeMessages(value)) {
    const digest = digestMessages(value);
    if (digest) out.push({ text: clip(digest, MAX_MEMORY_TEXT).text, ...(context?.title ? { title: context.title } : {}), kind: "dialogue", tags: [], importance: 0.5, ...(context?.sessionId ? { sourceSession: context.sessionId } : {}) });
    handled = true;
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (looksLikeMessages(item)) {
        const digest = digestMessages(item);
        if (digest) out.push({ text: clip(digest, MAX_MEMORY_TEXT).text, title: `${context?.title ?? "对话记录"} ${i + 1}`, kind: "dialogue", tags: [], importance: 0.5, ...(context?.sessionId ? { sourceSession: context.sessionId } : {}) });
        handled = true;
      } else if (item && typeof item === "object") {
        const obj = item as any;
        const messages = obj.messages ?? obj.conversation ?? obj.dialogue;
        if (messages) {
          const digest = digestMessages(messages);
          if (digest) out.push({ text: clip(digest, MAX_MEMORY_TEXT).text, title: `${cleanInline(String(obj.title ?? obj.session_id ?? obj.sessionId ?? context?.title ?? "对话记录"), 80)}`, kind: "dialogue", tags: tagsFrom(obj), importance: normalizeImportance(obj.importance), ...(obj.session_id || obj.sessionId ? { sourceSession: String(obj.session_id ?? obj.sessionId) } : {}), ...(obj.created_at || obj.createdAt ? { createdAt: normalizeTimestamp(obj.created_at ?? obj.createdAt) } : {}) });
          handled = true;
        } else {
          const memory = normalizeMemory(obj, out.length, warnings, context);
          if (memory) { out.push(memory); handled = true; }
        }
      }
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (looksLikeMessages(item)) {
        const digest = digestMessages(item);
        if (digest) out.push({ text: clip(digest, MAX_MEMORY_TEXT).text, title: context?.title ?? `对话记录 ${key}`, kind: "dialogue", tags: [], importance: 0.5, sourceSession: key });
        handled = true;
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const obj = item as any;
        if (obj.messages ?? obj.conversation) {
          const digest = digestMessages(obj.messages ?? obj.conversation);
          if (digest) out.push({ text: clip(digest, MAX_MEMORY_TEXT).text, title: cleanInline(String(obj.title ?? key), 80), kind: "dialogue", tags: tagsFrom(obj), importance: normalizeImportance(obj.importance), sourceSession: key });
          handled = true;
        } else {
          const memory = normalizeMemory({ sourceId: key, ...obj }, out.length, warnings, { ...context, sessionId: context?.sessionId ?? key });
          if (memory) { out.push(memory); handled = true; }
        }
      }
    }
  }
  return handled;
}

/* ------------------------------ SillyTavern 角色卡 ------------------------------ */

function cardData(root: any): { data: Record<string, any>; version: string } | null {
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  if (root.spec && /^chara_card_v(2|3)/i.test(String(root.spec)) && root.data && typeof root.data === "object" && !Array.isArray(root.data)) {
    return { data: root.data, version: /v3/i.test(String(root.spec)) ? "v3" : "v2" };
  }
  if (root.data && typeof root.data === "object" && !Array.isArray(root.data)) {
    const d = root.data;
    if (typeof d.name === "string" && ["description", "personality", "scenario", "first_mes", "mes_example", "system_prompt"].some((k) => typeof d[k] === "string" && d[k].trim())) {
      return { data: d, version: "v2" };
    }
  }
  if (typeof root.name === "string" && ["description", "personality", "scenario", "first_mes", "mes_example"].some((k) => typeof root[k] === "string" && root[k].trim())) {
    return { data: root, version: "v1" };
  }
  return null;
}

function cardToPersona(card: { data: Record<string, any>; version: string }, warnings: string[]): ParsedPersona {
  const d = card.data;
  const name = normalizeName(nonEmptyString(d.name), "");
  if (!name) fail("角色卡缺少角色名称。");
  const sections: string[] = [];
  const pushSection = (heading: string, value: unknown) => {
    const content = cleanText(typeof value === "string" ? value : "");
    if (content) sections.push(`## ${heading}\n${content}`);
  };
  pushSection("Description", d.description);
  pushSection("Personality", d.personality);
  pushSection("Scenario", d.scenario);
  pushSection("System Prompt", d.system_prompt);
  pushSection("Example Dialogue", d.mes_example);
  pushSection("First Message", d.first_mes);
  pushSection("Post-History Instructions", d.post_history_instructions);
  if (!sections.length) fail("角色卡中没有可提取的描述、性格或开场白。");
  const prompt = `# ${name}\n\n${sections.join("\n\n")}`;
  if (d.character_book || d.extensions || d.creator_notes || d.alternate_greetings) {
    warnings.push("角色卡中的世界书/扩展字段/作者备注/备用开场白未自动写入人格提示词；如需可在导入预览中手动补充。");
  }
  return { name, prompt: normalizePrompt(prompt) };
}

/* ------------------------------ PNG 角色卡 ------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function decodeUtf8Strict(buffer: Uint8Array, label = "文件"): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    fail(`${label}不是有效的 UTF-8 文本。`);
  }
}

function decodeCardChunkPayload(payload: string): string | null {
  const cleaned = payload.replace(/\s+/g, "");
  if (!cleaned) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  const padded = cleaned + "=".repeat((4 - (cleaned.length % 4)) % 4);
  let bytes: Buffer;
  try { bytes = Buffer.from(padded, "base64"); } catch { return null; }
  if (bytes.length === 0 || bytes.length > MAX_FILE_BYTES) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
}

function parsePngCard(bytes: Buffer): { json: string; chunk: string } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 8 || signature.some((b, i) => bytes[i] !== b)) fail("不是有效的 PNG 文件。");
  const candidates: { keyword: string; payload: string; chunk: string }[] = [];
  let offset = 8;
  let chunks = 0;
  while (offset + 12 <= bytes.length) {
    if (++chunks > 10000) fail("PNG 块数量异常，已停止解析。");
    const length = bytes.readUInt32BE(offset);
    if (length > MAX_FILE_BYTES || offset + 12 + length > bytes.length) fail("PNG 文件结构损坏。");
    const typeBuf = bytes.subarray(offset + 4, offset + 8);
    const type = typeBuf.toString("latin1");
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const declaredCrc = bytes.readUInt32BE(offset + 8 + length);
    offset += 12 + length;
    if (type === "IEND") break;
    if (type !== "tEXt" && type !== "iTXt" && type !== "zTXt") continue;
    if (crc32(Buffer.concat([typeBuf, data])) !== declaredCrc) continue;
    const zero = data.indexOf(0);
    if (zero <= 0 || zero > 80) continue;
    const keyword = data.subarray(0, zero).toString("latin1").toLowerCase();
    if (keyword !== "chara" && keyword !== "ccv3") continue;
    if (type === "tEXt") {
      candidates.push({ keyword, payload: data.subarray(zero + 1).toString("latin1"), chunk: type });
    } else if (type === "zTXt") {
      if (zero + 2 > data.length) continue;
      try {
        const inflated = inflateSync(data.subarray(zero + 2), { maxOutputLength: MAX_FILE_BYTES });
        candidates.push({ keyword, payload: inflated.toString("latin1"), chunk: type });
      } catch { /* 损坏块忽略 */ }
    } else {
      if (zero + 3 > data.length) continue;
      const compressionFlag = data[zero + 1];
      const langEnd = data.indexOf(0, zero + 3);
      if (langEnd < 0) continue;
      const translatedEnd = data.indexOf(0, langEnd + 1);
      if (translatedEnd < 0) continue;
      const raw = data.subarray(translatedEnd + 1);
      try {
        const payloadBuf = compressionFlag === 1 ? inflateSync(raw, { maxOutputLength: MAX_FILE_BYTES }) : raw;
        candidates.push({ keyword, payload: payloadBuf.toString("utf8"), chunk: type });
      } catch { /* 压缩块损坏则忽略 */ }
    }
  }
  // ccv3 优先
  candidates.sort((a, b) => (a.keyword === "ccv3" ? -1 : 0) - (b.keyword === "ccv3" ? -1 : 0));
  for (const candidate of candidates) {
    const decoded = decodeCardChunkPayload(candidate.payload);
    if (decoded) return { json: decoded, chunk: candidate.chunk };
  }
  fail("PNG 中没有可读取的 SillyTavern 角色卡数据（chara/ccv3 块缺失或损坏）。");
}

/* ------------------------------ JSON 适配 ------------------------------ */

function parsePersonaJson(root: any, warnings: string[]): ParsedPersona | null {
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  const fmt = String(root.format ?? "").toLowerCase();
  if (fmt === "whalelife-persona") {
    const name = normalizeName(nonEmptyString(root.name), "");
    if (!name) fail("人格文件缺少名称。");
    if (typeof root.prompt !== "string" || !root.prompt.trim()) fail("这个文件不包含人格提示词（可能只导出了名称），不能用于导入人格。");
    return { name, prompt: normalizePrompt(root.prompt) };
  }
  const card = cardData(root);
  if (card) return cardToPersona(card, warnings);
  if (typeof root.name === "string" && !hasMemoryContainer(root)) {
    const prompt = pickText(root, ["prompt", "system_prompt", "systemPrompt", "instructions"]);
    if (prompt.trim()) {
      const name = normalizeName(root.name, "");
      if (!name) fail("人格文件缺少名称。");
      return { name, prompt: normalizePrompt(prompt) };
    }
  }
  if (root.persona && typeof root.persona === "object" && typeof root.persona.name === "string" && !hasMemoryContainer(root)) {
    const prompt = pickText(root.persona, ["prompt", "system_prompt", "systemPrompt", "instructions"]);
    if (prompt.trim()) {
      const name = normalizeName(root.persona.name, "");
      if (!name) fail("人格文件缺少名称。");
      return { name, prompt: normalizePrompt(prompt) };
    }
  }
  return null;
}

function hasMemoryContainer(root: any): boolean {
  if (!root || typeof root !== "object") return false;
  for (const key of ["memories", "long_term_memories", "longTermMemories", "long_term_memory", "facts", "entries", "items", "notes", "records", "diary", "diaries", "conversations", "sessions", "short_term_memories", "shortTermMemories"]) {
    const value = root[key];
    if (Array.isArray(value) && value.length) return true;
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) return true;
  }
  return Array.isArray(root.messages) || Array.isArray(root.source_messages);
}

function looksLikeLivingMemory(root: any): boolean {
  return !!root && typeof root === "object" && !Array.isArray(root) &&
    (String(root.format ?? "").toLowerCase() === "livingmemory" || (Array.isArray(root.memories) && root.memories.some((m: any) => m && typeof m === "object" && ("source_messages" in m || "storage_created_at" in m || "original_id" in m))));
}

function parseLivingMemory(root: any, warnings: string[]): ParsedMemory[] {
  const memories: ParsedMemory[] = [];
  const list = Array.isArray(root.memories) ? root.memories : [];
  if (!list.length) warnings.push("LivingMemory 导出里没有记忆条目。");
  addMemories(memories, list, warnings);
  return memories;
}

function parseArchiveExport(root: any, warnings: string[]): ParsedMemory[] {
  const memories: ParsedMemory[] = [];
  const list = Array.isArray(root.records) ? root.records : [];
  addMemories(memories, list, warnings);
  return memories;
}

function extractJsonMemories(root: any, warnings: string[]): ParsedMemory[] {
  const memories: ParsedMemory[] = [];
  if (root === null || root === undefined) fail("JSON 内容为空。");
  if (typeof root === "string") {
    const m = normalizeMemory(root, 0, warnings);
    return m ? [m] : [];
  }
  if (Array.isArray(root)) {
    if (looksLikeMessages(root)) {
      addConversations(memories, root, warnings, { title: "对话记录" });
    } else {
      for (let i = 0; i < root.length; i++) {
        const item = root[i];
        if (looksLikeMessages(item)) addConversations(memories, item, warnings, { title: `对话记录 ${i + 1}` });
        else addMemories(memories, [item], warnings, MAX_MEMORIES_PER_IMPORT - memories.length);
        if (memories.length >= MAX_MEMORIES_PER_IMPORT) break;
      }
    }
    return memories;
  }
  if (!root || typeof root !== "object") fail("JSON 中没有识别到记忆条目。");
  if (looksLikeMessages(root.messages)) addConversations(memories, root.messages, warnings, { title: typeof root.title === "string" ? root.title : "对话记录" });
  for (const key of ["conversations", "sessions", "short_term_memories", "shortTermMemories"]) {
    if (root[key] !== undefined) addConversations(memories, root[key], warnings, { title: key === "sessions" ? "会话记录" : "对话记录" });
  }
  for (const key of ["memories", "long_term_memories", "longTermMemories", "long_term_memory", "facts", "entries", "items", "notes", "records", "diary", "diaries"]) {
    if (root[key] === undefined) continue;
    const list = entryList(root[key]);
    const context = key === "diary" || key === "diaries"
      ? { title: "日记", kindHint: "diary" }
      : key === "facts" ? { title: "事实", kindHint: "fact" }
      : key === "notes" ? { title: "笔记", kindHint: "note" }
      : {};
    addMemories(memories, list, warnings, MAX_MEMORIES_PER_IMPORT - memories.length, context);
    if (memories.length >= MAX_MEMORIES_PER_IMPORT) break;
  }
  if (!memories.length) {
    const single = normalizeMemory(root, 0, warnings);
    if (single) memories.push(single);
  }
  if (!memories.length) fail("JSON 中没有识别到记忆条目。");
  return memories;
}

function parseJsonl(text: string, warnings: string[]): ParsedMemory[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) fail("JSONL 文件为空。");
  if (lines.length > 100000) fail("JSONL 行数过多，已停止解析。");
  const objects: any[] = [];
  for (let i = 0; i < lines.length; i++) {
    try { objects.push(JSON.parse(lines[i])); }
    catch { fail(`JSONL 第 ${i + 1} 行不是有效的 JSON。`); }
  }
  const memories: ParsedMemory[] = [];
  if (objects.every((o) => o && typeof o === "object" && ("role" in o || "sender" in o || "speaker" in o) && anyText(o, ["content", "text", "message", "value"]))) {
    // 连续消息分组为对话记录，每组最多 20 条 / 约 2400 字
    let group: any[] = [];
    let size = 0;
    const flush = () => {
      if (!group.length) return;
      const digest = digestMessages(group, 3000);
      if (digest) memories.push({ text: clip(digest, MAX_MEMORY_TEXT).text, title: `对话记录 ${memories.length + 1}`, kind: "dialogue", tags: [], importance: 0.5 });
      group = []; size = 0;
    };
    for (const obj of objects) {
      const length = typeof obj.content === "string" ? obj.content.length : 0;
      if (group.length >= 20 || (group.length && size + length > 2400)) flush();
      group.push(obj); size += length;
    }
    flush();
    return memories;
  }
  for (let i = 0; i < objects.length; i++) {
    const obj = objects[i];
    if (Array.isArray(obj)) addMemories(memories, obj, warnings, MAX_MEMORIES_PER_IMPORT - memories.length);
    else {
      const m = normalizeMemory(obj, i, warnings);
      if (m) memories.push(m);
    }
    if (memories.length >= MAX_MEMORIES_PER_IMPORT) { warnings.push(`超过单次导入上限 ${MAX_MEMORIES_PER_IMPORT} 条，其余内容已忽略。`); break; }
  }
  if (!memories.length) fail("JSONL 中没有可迁移的记忆。");
  return memories;
}

/* ------------------------------ 文本 / Markdown ------------------------------ */

function parseMarkdown(text: string, warnings: string[]): ParsedMemory[] {
  let lines = text.split(/\r?\n/);
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (end > 0) lines = lines.slice(end + 1);
  }
  const memories: ParsedMemory[] = [];
  let title = "";
  let buffer: string[] = [];
  const flush = () => {
    const body = cleanText(buffer.join("\n"));
    buffer = [];
    if (!body || /^[-*_]{3,}$/.test(body)) return;
    if (memories.length >= MAX_MEMORIES_PER_IMPORT) return;
    const clipped = clip(body, MAX_MEMORY_TEXT);
    if (clipped.truncated) warnings.push(`部分段落超过 ${MAX_MEMORY_TEXT} 字，已截断。`);
    memories.push({
      text: clipped.text,
      ...(title ? { title: clip(cleanInline(title, 120), 80).text } : {}),
      kind: normalizeKind("", title, body),
      tags: [],
      importance: 0.5,
      ...(clipped.truncated ? { truncated: true } : {}),
    });
  };
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      title = heading[2].replace(/[*_`]/g, "").trim();
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    buffer.push(line);
  }
  flush();
  if (memories.length >= MAX_MEMORIES_PER_IMPORT) warnings.push(`超过单次导入上限 ${MAX_MEMORIES_PER_IMPORT} 条，其余内容已忽略。`);
  if (!memories.length) fail("文本文件中没有可读取的内容。");
  return memories;
}

/* ------------------------------ 入口 ------------------------------ */

function isPng(bytes: Buffer): boolean {
  return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

function dedupeWarnings(warnings: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const warning of warnings) {
    if (!warning || seen.has(warning)) continue;
    seen.add(warning);
    output.push(warning);
    if (output.length >= 24) break;
  }
  return output;
}

export function parseMigrationFile(fileName: string, bytes: Uint8Array): ParsedImport {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const safeName = cleanInline(fileName || "未命名文件", 180) || "未命名文件";
  if (buffer.length === 0) fail("文件为空。");
  if (buffer.length > MAX_FILE_BYTES) fail(`文件超过 ${Math.floor(MAX_FILE_BYTES / 1024 / 1024)} MiB 上限。`);
  const bytesHash = createHash("sha256").update(buffer).digest("hex");
  const warnings: string[] = [];
  const lower = safeName.toLowerCase();

  if (isPng(buffer)) {
    const { json, chunk } = parsePngCard(buffer);
    let root: any;
    try { root = JSON.parse(json); } catch { fail("PNG 中的角色卡数据不是有效的 JSON。"); }
    const card = cardData(root);
    const persona = card ? cardToPersona(card, warnings) : parsePersonaJson(root, warnings);
    if (!persona) fail("PNG 中的角色卡缺少可读取的人格信息。");
    return { format: "sillytavern-png", formatLabel: "SillyTavern 角色卡（PNG）", fileName: safeName, bytesHash, persona, memories: [], warnings: dedupeWarnings(warnings) };
  }
  if (buffer.includes(0)) {
    fail("不支持二进制文件；请使用 SillyTavern PNG/JSON、LivingMemory JSON、迁忆备份 JSON、JSON/JSONL 或 Markdown/TXT。");
  }
  const text = decodeUtf8Strict(buffer, "文件").replace(/^\ufeff/, "");
  const trimmed = text.trim();
  if (!trimmed) fail("文件内容为空。");
  const startsJson = trimmed.startsWith("{") || trimmed.startsWith("[");
  if (startsJson) {
    let root: any;
    try { root = JSON.parse(trimmed); }
    catch (error) {
      if (trimmed.includes("\n") || lower.endsWith(".jsonl")) {
        try {
          const memories = parseJsonl(trimmed, warnings);
          return { format: "jsonl", formatLabel: "JSONL 记录", fileName: safeName, bytesHash, memories, warnings: dedupeWarnings(warnings) };
        } catch (jsonlError) {
          // 文件本身就是 .jsonl 时，以逐行解析的错误为准，避免把用户引向错误的 JSON 提示。
          if (lower.endsWith(".jsonl")) fail(errorMessage(jsonlError));
        }
      }
      fail("JSON 解析失败：" + (error instanceof Error ? error.message : "格式错误"));
    }
    if (root && typeof root === "object" && !Array.isArray(root) && String(root.format ?? "").toLowerCase() === "whalelife-memory-archive") {
      const memories = parseArchiveExport(root, warnings);
      return { format: "whalelife-archive", formatLabel: "迁忆备份", fileName: safeName, bytesHash, memories, warnings: dedupeWarnings(warnings) };
    }
    if (looksLikeLivingMemory(root)) {
      const memories = parseLivingMemory(root, warnings);
      return { format: "livingmemory-json", formatLabel: "LivingMemory 记忆导出（JSON）", fileName: safeName, bytesHash, memories, warnings: dedupeWarnings(warnings) };
    }
    const card = cardData(root);
    if (card) {
      const persona = cardToPersona(card, warnings);
      return { format: "sillytavern-" + card.version, formatLabel: "SillyTavern 角色卡（" + card.version.toUpperCase() + "）", fileName: safeName, bytesHash, persona, memories: [], warnings: dedupeWarnings(warnings) };
    }
    const persona = parsePersonaJson(root, warnings);
    const hasMemories = hasMemoryContainer(root) || (Array.isArray(root) && root.length);
    if (persona && !hasMemories) {
      return { format: "persona-json", formatLabel: "人格 JSON", fileName: safeName, bytesHash, persona, memories: [], warnings: dedupeWarnings(warnings) };
    }
    const memories = extractJsonMemories(root, warnings);
    return {
      format: "json", formatLabel: personaLanguageLabel(root), fileName: safeName, bytesHash,
      ...(persona ? { persona } : {}), memories, warnings: dedupeWarnings(warnings),
    };
  }
  if (lower.endsWith(".jsonl") || (lower.endsWith(".json") && !trimmed.startsWith("{"))) {
    const memories = parseJsonl(trimmed, warnings);
    return { format: "jsonl", formatLabel: "JSONL 记录", fileName: safeName, bytesHash, memories, warnings: dedupeWarnings(warnings) };
  }
  if (lower.endsWith(".json")) fail("JSON 解析失败：文件不是有效的 JSON。");
  const memories = parseMarkdown(text, warnings);
  return { format: lower.endsWith(".md") || lower.endsWith(".markdown") ? "markdown" : "text", formatLabel: lower.endsWith(".md") || lower.endsWith(".markdown") ? "Markdown 笔记" : "纯文本笔记", fileName: safeName, bytesHash, memories, warnings: dedupeWarnings(warnings) };
}

function personaLanguageLabel(root: any): string {
  return "通用 JSON";
}

/** parse 失败时把内部错误转成对用户有意义的文字。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}