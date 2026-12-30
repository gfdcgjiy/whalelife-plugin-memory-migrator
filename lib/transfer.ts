/*! 迁忆 memory-migrator · 人格导入/导出适配器。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 *
 * 只通过宿主 ctx.personas.registerTransfer 提供的受控流程：
 * 解析文件返回草稿，由用户预览、编辑、确认后创建新人格；不覆盖旧人格。
 */

import type { PersonaDraft, PersonaTransferAdapter, PersonaTransferFile } from "../../../core/plugin-api.ts";
import { cleanText, parseMigrationFile } from "./formats.ts";

export type TransferHooks = {
  onImported?: () => void | Promise<void>;
};

function safeFileName(name: string | undefined): string {
  const cleaned = (name ?? "")
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return (cleaned || "persona") + ".persona.json";
}

export function serializePersonaFile(fields: Partial<PersonaDraft>): PersonaTransferFile {
  const doc: Record<string, unknown> = { format: "whalelife-persona", version: 1, exportedAt: new Date().toISOString() };
  if (typeof fields?.name === "string" && fields.name.trim()) doc.name = fields.name;
  if (typeof fields?.prompt === "string") doc.prompt = fields.prompt;
  const bytes = Buffer.from(JSON.stringify(doc, null, 2) + "\n", "utf8");
  return { filename: safeFileName(doc.name as string | undefined), bytes: new Uint8Array(bytes) };
}

export function parsePersonaFile(file: PersonaTransferFile): PersonaDraft {
  if (!file || typeof file.filename !== "string" || !(file.bytes instanceof Uint8Array)) throw new Error("人格文件无效。");
  const parsed = parseMigrationFile(file.filename, file.bytes);
  if (!parsed.persona) {
    if (parsed.memories.length) throw new Error(`这个文件包含 ${parsed.memories.length} 条记忆，但没有可用的人格内容；请到「迁忆」页面导入记忆。`);
    throw new Error("这个文件里没有可用的人格内容。支持 SillyTavern 角色卡（PNG/V2/V3 JSON）、WhaleLife 迁忆人格文件或通用人格 JSON。");
  }
  const name = cleanText(parsed.persona.name).replace(/\s+/g, " ").trim();
  if (!name) throw new Error("人格文件缺少名称。");
  // 不修改插件的其它状态；返回的草稿会由宿主控制台预览，用户可编辑后再确认创建。
  return { name, prompt: parsed.persona.prompt };
}

export function createTransferAdapter(hooks: TransferHooks = {}): PersonaTransferAdapter {
  const adapter: PersonaTransferAdapter = {
    parse: parsePersonaFile,
    serialize: serializePersonaFile,
  };
  if (typeof hooks.onImported === "function") adapter.onImported = hooks.onImported;
  return adapter;
}