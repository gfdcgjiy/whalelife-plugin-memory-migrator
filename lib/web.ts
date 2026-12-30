/*! 迁忆 memory-migrator · 控制台页面与本地 API。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Context } from "../../../core/context.ts";
import { ArchiveError, type ArchiveSettings, type MemoryArchive } from "./archive.ts";
import { MAX_FILE_BYTES, errorMessage, parseMigrationFile, type ParsedImport } from "./formats.ts";

const BASE = "/plugins/memory-migrator/";
const SMALL_BODY = 256 * 1024;
const UPLOAD_BODY = Math.ceil(MAX_FILE_BYTES / 3) * 4 + 256 * 1024;
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 4;

type Pending = ParsedImport & { previewId: string; createdAt: number; expiresAt: number };

const assets = new Map<string, string>();
function asset(name: string): string {
  let content = assets.get(name);
  if (content === undefined) {
    content = readFileSync(new URL(`../ui/${name}`, import.meta.url), "utf8");
    assets.set(name, content);
  }
  return content;
}

function sendJson(res: any, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function sendText(res: any, status: number, type: string, body: string): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readBody(req: any, limit: number): Promise<Buffer> {
  const declared = Number(req.headers?.["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, "请求内容过大。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "请求内容过大。");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: any, limit = SMALL_BODY): Promise<any> {
  const raw = await readBody(req, limit);
  const text = raw.toString("utf8").trim();
  if (!text) return {};
  try { return JSON.parse(text); }
  catch { throw new HttpError(400, "请求不是有效的 JSON。"); }
}

function decodeUpload(value: unknown): Buffer {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, "缺少文件内容。");
  let data = value;
  if (data.startsWith("data:")) {
    const comma = data.indexOf(",");
    if (comma < 0 || !/;base64/i.test(data.slice(0, comma))) throw new HttpError(400, "文件编码格式无效。");
    data = data.slice(comma + 1);
  }
  const cleaned = data.replace(/\s+/g, "");
  if (!cleaned) throw new HttpError(400, "文件为空。");
  if (cleaned.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4) throw new HttpError(413, `文件超过 ${Math.floor(MAX_FILE_BYTES / 1024 / 1024)} MiB 上限。`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) throw new HttpError(400, "文件编码无效（需要 Base64）。");
  const buffer = Buffer.from(cleaned, "base64");
  if (!buffer.length) throw new HttpError(400, "文件为空。");
  if (buffer.length > MAX_FILE_BYTES) throw new HttpError(413, `文件超过 ${Math.floor(MAX_FILE_BYTES / 1024 / 1024)} MiB 上限。`);
  const canonical = buffer.toString("base64").replace(/=+$/, "");
  if (canonical !== cleaned.replace(/=+$/, "")) throw new HttpError(400, "文件编码无效（Base64 校验未通过）。");
  return buffer;
}

function fail(res: any, error: unknown, ctx: Context): void {
  if (res.writableEnded) return;
  if (error instanceof HttpError) { sendJson(res, error.status, { ok: false, error: "invalid", message: error.message }); return; }
  if (error instanceof ArchiveError) {
    const status = error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400;
    sendJson(res, status, { ok: false, error: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) });
    return;
  }
  if ((error as any)?.name === "AbortError" || (error as any)?.name === "WebClientDisconnectedError") return;
  ctx.logger.warn("迁忆接口出错", { error: errorMessage(error) });
  sendJson(res, 500, { ok: false, error: "internal", message: errorMessage(error) });
}

function previewSummary(pending: Pending) {
  return {
    previewId: pending.previewId,
    fileName: pending.fileName,
    format: pending.format,
    formatLabel: pending.formatLabel,
    bytesHash: pending.bytesHash,
    persona: pending.persona ? { name: pending.persona.name, promptChars: Array.from(pending.persona.prompt).length, promptPreview: Array.from(pending.persona.prompt).slice(0, 220).join("") } : null,
    memoryCount: pending.memories.length,
    sample: pending.memories.slice(0, 4).map((m) => ({
      ...(m.title ? { title: m.title } : {}), kind: m.kind,
      preview: Array.from(m.text).slice(0, 120).join("") + (Array.from(m.text).length > 120 ? "…" : ""),
      date: (m.occurredAt ?? m.createdAt ?? "").slice(0, 10), importance: m.importance,
    })),
    warnings: pending.warnings,
    canCommit: pending.memories.length > 0,
  };
}

export function registerWeb(ctx: Context, archive: MemoryArchive): void {
  const pending = new Map<string, Pending>();

  function prunePending(): void {
    const now = Date.now();
    for (const [id, item] of pending) if (item.expiresAt <= now) pending.delete(id);
    while (pending.size >= MAX_PENDING) {
      const oldest = [...pending.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) break;
      pending.delete(oldest.previewId);
    }
  }

  async function personaChoices(): Promise<{ id: string; name: string }[]> {
    try { return ctx.personas.list().map((p) => ({ id: p.id, name: p.name })); }
    catch { return []; }
  }

  async function stateSnapshot() {
    const stats = await archive.stats();
    const bundles = await archive.listBundles();
    const personas = await personaChoices();
    let lastImportedAt = "";
    try {
      const record = await ctx.config.read<any>("transfer.json");
      if (record && typeof record.lastImportedAt === "string") lastImportedAt = record.lastImportedAt;
    } catch { /* 没导入过人格时没有这个文件 */ }
    return {
      stats,
      bundles,
      personas,
      settings: stats.settings,
      lastImportedAt,
      limits: { maxFileBytes: MAX_FILE_BYTES, maxRecords: stats.maxRecords },
    };
  }

  ctx.web.page(BASE, async (_req: any, res: any) => {
    try { sendText(res, 200, "text/html; charset=utf-8", asset("index.html")); }
    catch (error) {
      ctx.logger.warn("迁忆页面加载失败", { error: errorMessage(error) });
      sendText(res, 500, "text/plain; charset=utf-8", "迁忆页面加载失败，请稍后重试。");
    }
  }, { title: "迁忆", navigation: true });

  ctx.web.page(BASE + "app.js", async (_req: any, res: any) => {
    try { sendText(res, 200, "text/javascript; charset=utf-8", asset("app.js")); }
    catch { sendText(res, 500, "text/plain; charset=utf-8", "脚本加载失败。"); }
  });

  ctx.web.page(BASE + "app.css", async (_req: any, res: any) => {
    try { sendText(res, 200, "text/css; charset=utf-8", asset("app.css")); }
    catch { sendText(res, 500, "text/plain; charset=utf-8", "样式加载失败。"); }
  });

  ctx.web.api(BASE + "api/state", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      sendJson(res, 200, { ok: true, ...(await stateSnapshot()) });
    } catch (error) { fail(res, error, ctx); }
  });

  ctx.web.api(BASE + "api/preview", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, UPLOAD_BODY);
      const bytes = decodeUpload(body?.data);
      const fileName = typeof body?.filename === "string" ? body.filename : "未命名文件";
      let parsed: ParsedImport;
      try { parsed = parseMigrationFile(fileName, bytes); }
      catch (error) { throw new HttpError(400, errorMessage(error)); }
      prunePending();
      let previewId = randomBytes(12).toString("hex");
      while (pending.has(previewId)) previewId = randomBytes(12).toString("hex");
      const now = Date.now();
      const item: Pending = { ...parsed, previewId, createdAt: now, expiresAt: now + PREVIEW_TTL_MS };
      pending.set(previewId, item);
      sendJson(res, 200, { ok: true, preview: previewSummary(item), personas: await personaChoices() });
    } catch (error) { fail(res, error, ctx); }
  });

  ctx.web.api(BASE + "api/cancel", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, SMALL_BODY);
      if (typeof body?.previewId === "string") pending.delete(body.previewId);
      sendJson(res, 200, { ok: true });
    } catch (error) { fail(res, error, ctx); }
  });

  ctx.web.api(BASE + "api/commit", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, SMALL_BODY);
      const previewId = typeof body?.previewId === "string" ? body.previewId : "";
      const item = pending.get(previewId);
      if (!item || item.expiresAt <= Date.now()) {
        if (item) pending.delete(previewId);
        throw new HttpError(400, "导入预览已过期或已处理，请重新选择文件。");
      }
      if (!item.memories.length) throw new HttpError(400, "这个文件里没有可导入的记忆条目。");
      let personaId: string | undefined;
      let personaName: string | undefined;
      if (typeof body?.personaId === "string" && body.personaId.trim()) {
        const choice = (await personaChoices()).find((p) => p.id === body.personaId.trim());
        if (!choice) throw new HttpError(400, "选择的人格不存在，请刷新页面后重选（或让潮生先创建人格）。");
        personaId = choice.id;
        personaName = choice.name;
      }
      const result = await archive.commitImport(item.memories, {
        sourceFormat: item.format, sourceLabel: item.formatLabel, fileName: item.fileName,
        bytesHash: item.bytesHash, ...(personaId ? { personaId, personaName } : {}), warnings: item.warnings,
      });
      pending.delete(previewId);
      sendJson(res, 200, { ok: true, result, ...(await stateSnapshot()) });
    } catch (error) { fail(res, error, ctx); }
  });

  ctx.web.api(BASE + "api/search", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, SMALL_BODY);
      const query = typeof body?.query === "string" ? body.query : "";
      const result = await archive.search(query, {
        ...(typeof body?.bundleId === "string" && body.bundleId.trim() ? { bundleId: body.bundleId.trim() } : {}),
        limit: Number.isInteger(body?.limit) ? body.limit : 20,
        offset: Number.isInteger(body?.offset) ? body.offset : 0,
      });
      sendJson(res, 200, {
        ok: true, total: result.total, offset: result.offset, limit: result.limit, query: result.query,
        items: result.items.map((hit) => ({
          ...hit.record,
          sourceLabel: hit.bundle.sourceLabel, fileName: hit.bundle.fileName,
          ...(hit.bundle.personaId ? { bundlePersonaId: hit.bundle.personaId } : {}),
          ...(hit.bundle.personaName ? { bundlePersonaName: hit.bundle.personaName } : {}),
          score: hit.score, coverage: hit.coverage, snippet: hit.snippet,
        })),
      });
    } catch (error) { fail(res, error, ctx); }
  });

  ctx.web.api(BASE + "api/record", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, SMALL_BODY);
      if (typeof body?.id !== "string" || !body.id.trim()) throw new HttpError(400, "缺少记录 id。");
      const found = await archive.getRecord(body.id.trim());
      if (!found) throw new ArchiveError("not_found", "没有找到这条迁忆记录。");
      sendJson(res, 200, { ok: true, ...found });
    } catch (error) { fail(res, error, ctx); }
  });

  ctx.web.api(BASE + "api/bundles/remove", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, SMALL_BODY);
      if (typeof body?.bundleId !== "string" || !body.bundleId.trim()) throw new HttpError(400, "缺少批次 id。");
      const result = await archive.removeBundle(body.bundleId.trim(), body.confirm === true);
      sendJson(res, 200, { ok: true, result, ...(await stateSnapshot()) });
    } catch (error) { fail(res, error, ctx); }
  });

  ctx.web.api(BASE + "api/settings", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, SMALL_BODY);
      const patch: Partial<ArchiveSettings> = {};
      if (body?.contextInjection !== undefined) {
        if (typeof body.contextInjection !== "boolean") throw new HttpError(400, "contextInjection 必须是布尔值。");
        patch.contextInjection = body.contextInjection;
      }
      if (body?.maxSnippets !== undefined) {
        if (!Number.isInteger(body.maxSnippets) || body.maxSnippets < 1 || body.maxSnippets > 5) throw new HttpError(400, "每轮片段数必须是 1–5 的整数。");
        patch.maxSnippets = body.maxSnippets;
      }
      if (body?.maxChars !== undefined) {
        if (!Number.isInteger(body.maxChars) || body.maxChars < 200 || body.maxChars > 900) throw new HttpError(400, "总字数上限必须是 200–900 的整数。");
        patch.maxChars = body.maxChars;
      }
      const settings = await archive.updateSettings(patch);
      sendJson(res, 200, { ok: true, settings });
    } catch (error) { fail(res, error, ctx); }
  });

  ctx.web.api(BASE + "api/export", async (req: any, res: any) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      sendJson(res, 200, await archive.exportArchive());
    } catch (error) { fail(res, error, ctx); }
  });
}