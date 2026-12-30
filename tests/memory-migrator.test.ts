import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  MAX_FILE_BYTES, MAX_PROMPT_BYTES, parseMigrationFile, errorMessage,
} from "../lib/formats.ts";
import {
  ArchiveError, MemoryArchive, MAX_RECORDS, normalizeArchive,
} from "../lib/archive.ts";
import { createTransferAdapter, parsePersonaFile, serializePersonaFile } from "../lib/transfer.ts";
import { registerTools } from "../lib/tools.ts";

/* ------------------------------ 辅助 ------------------------------ */

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer, badCrc = false): Buffer {
  const typeBuf = Buffer.from(type, "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(badCrc ? (crc32(Buffer.concat([typeBuf, data])) ^ 0xffffffff) >>> 0 : crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makePng(chunks: Buffer[]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), ...chunks, pngChunk("IEND", Buffer.alloc(0))]);
}

function textChunk(keyword: string, payload: string, badCrc = false): Buffer {
  return pngChunk("tEXt", Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.from([0]), Buffer.from(payload, "latin1")]), badCrc);
}
function ztxtChunk(keyword: string, payload: string): Buffer {
  return pngChunk("zTXt", Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.from([0, 0]), deflateSync(Buffer.from(payload, "latin1"))]));
}
function itxtChunk(keyword: string, payload: string, compressed = false): Buffer {
  const body = Buffer.from(payload, "utf8");
  const data = Buffer.concat([Buffer.from(keyword, "latin1"), Buffer.from([0, compressed ? 1 : 0, 0]), Buffer.from([0]), Buffer.from([0]), compressed ? deflateSync(body) : body]);
  return pngChunk("iTXt", data);
}
function cardB64(card: unknown): string { return Buffer.from(JSON.stringify(card), "utf8").toString("base64"); }

function v2Card(name = "林檎", extra: Record<string, unknown> = {}) {
  return {
    spec: "chara_card_v2", spec_version: "2.0",
    data: {
      name, description: "一位喜欢喝茶的占卜师。", personality: "温和、冷静", scenario: "城郊的小店",
      first_mes: "欢迎光临。", mes_example: "<START>\n{{user}}: 你好\n{{char}}: 请坐。",
      system_prompt: "保持温和语气。",
      creator_notes: "作者备注", alternate_greetings: ["备用开场"], character_book: { entries: [] },
      ...extra,
    },
  };
}

function makeArchive() {
  let saved: unknown = {};
  const storage = {
    load: async () => structuredClone(saved),
    save: async (data: unknown) => { saved = structuredClone(data); },
  };
  return { archive: new MemoryArchive(storage), saved: () => saved };
}

const BASE_META = { sourceFormat: "test", sourceLabel: "测试来源", fileName: "test.json", bytesHash: "a".repeat(64) };

/* ------------------------------ 角色卡与人格 ------------------------------ */

test("SillyTavern V2 JSON：提取人格并忽略扩展字段", () => {
  const parsed = parseMigrationFile("card.json", Buffer.from(JSON.stringify(v2Card())));
  assert.equal(parsed.format, "sillytavern-v2");
  assert.equal(parsed.persona?.name, "林檎");
  assert.match(parsed.persona!.prompt, /^# 林檎/);
  assert.match(parsed.persona!.prompt, /## Description\n一位喜欢喝茶/);
  assert.match(parsed.persona!.prompt, /## First Message\n欢迎光临/);
  assert.equal(parsed.memories.length, 0);
  assert.ok(parsed.warnings.some((w) => /世界书|作者备注|备用开场白/.test(w)));
});

test("SillyTavern V3 嵌套数据与 V1 扁平卡片", () => {
  const v3 = { spec: "chara_card_v3", spec_version: "3.0", data: { name: "白露", description: "V3 描述", first_mes: "你好。", extensions: {} } };
  const p3 = parseMigrationFile("v3.json", Buffer.from(JSON.stringify(v3)));
  assert.equal(p3.format, "sillytavern-v3");
  assert.equal(p3.persona?.name, "白露");
  assert.match(p3.persona!.prompt, /V3 描述/);
  assert.ok(p3.warnings.some((w) => /世界书\/扩展字段/.test(w)));

  const v1 = { name: "旧卡", description: "旧版描述", personality: "安静" };
  const p1 = parseMigrationFile("v1.json", Buffer.from(JSON.stringify(v1)));
  assert.equal(p1.format, "sillytavern-v1");
  assert.equal(p1.persona?.name, "旧卡");
  assert.match(p1.persona!.prompt, /旧版描述/);
});

test("SillyTavern PNG：tEXt/chara、zTXt、iTXt、ccv3 优先与坏 CRC 跳过", () => {
  const b64 = cardB64(v2Card("茶茶"));
  const png = makePng([textChunk("chara", b64)]);
  const parsed = parseMigrationFile("card.png", png);
  assert.equal(parsed.format, "sillytavern-png");
  assert.equal(parsed.persona?.name, "茶茶");

  const zpng = makePng([ztxtChunk("chara", b64)]);
  assert.equal(parseMigrationFile("z.png", zpng).persona?.name, "茶茶");

  const ipng = makePng([itxtChunk("ccv3", cardB64({ spec: "chara_card_v3", data: { name: "压缩卡", description: "内容" } }), true)]);
  assert.equal(parseMigrationFile("i.png", ipng).persona?.name, "压缩卡");

  // ccv3 优先于 chara
  const both = makePng([
    textChunk("chara", cardB64(v2Card("旧名字"))),
    textChunk("ccv3", Buffer.from(JSON.stringify({ spec: "chara_card_v3", data: { name: "新名字", description: "新版描述" } })).toString("base64")),
  ]);
  assert.equal(parseMigrationFile("both.png", both).persona?.name, "新名字");

  // 坏 CRC 的块被忽略，后面的有效块仍可读取
  const badThenGood = makePng([
    textChunk("chara", cardB64(v2Card("坏块")), true),
    textChunk("chara", cardB64(v2Card("好块"))),
  ]);
  assert.equal(parseMigrationFile("crc.png", badThenGood).persona?.name, "好块");

  assert.throws(() => parseMigrationFile("none.png", makePng([])), /没有可读取的 SillyTavern 角色卡数据/);
});

test("人格 JSON、导出再导入与 32 KiB 上限", () => {
  const generic = parseMigrationFile("p.json", Buffer.from(JSON.stringify({ name: "小满", system_prompt: "你叫小满。" })));
  assert.equal(generic.format, "persona-json");
  assert.deepEqual(generic.persona, { name: "小满", prompt: "你叫小满。" });

  const nested = parseMigrationFile("p.json", Buffer.from(JSON.stringify({ persona: { name: "阿澄", prompt: "你叫阿澄。" } })));
  assert.equal(nested.persona?.name, "阿澄");

  const adapter = createTransferAdapter();
  assert.equal(typeof adapter.parse, "function");
  assert.equal(typeof adapter.serialize, "function");
  const serialized = serializePersonaFile({ name: "潮生", prompt: "你是潮生。" });
  assert.match(serialized.filename, /^潮生.*\.persona\.json$/);
  const draft = parsePersonaFile(serialized);
  assert.deepEqual(draft, { name: "潮生", prompt: "你是潮生。" });

  const badName = serializePersonaFile({ name: 'a/b:c*?"<>|', prompt: "x" });
  assert.equal(/[\\/:*?"<>|]/.test(badName.filename.replace(/\.persona\.json$/, "")), false);
  const emptyName = serializePersonaFile({ prompt: "x" });
  assert.equal(emptyName.filename, "persona.persona.json");

  // 只有记忆没有可导入人格的文件，进入人格导入时提示去迁忆页
  const memoryOnly = Buffer.from(JSON.stringify({ memories: [{ content: "一条记忆" }] }));
  assert.throws(() => parsePersonaFile({ filename: "m.json", bytes: new Uint8Array(memoryOnly) }), /包含 1 条记忆.*迁忆/);

  // 缺少 prompt 的人格文件拒绝
  assert.throws(() => parseMigrationFile("p.json", Buffer.from(JSON.stringify({ format: "whalelife-persona", version: 1, name: "空" }))), /不包含人格提示词/);

  const tooLong = "字".repeat(MAX_PROMPT_BYTES);
  assert.throws(() => parseMigrationFile("big.json", Buffer.from(JSON.stringify({ name: "大", prompt: tooLong }))), /32 KiB/);
});

/* ------------------------------ 记忆格式 ------------------------------ */

test("LivingMemory 导出 JSON：字段、来源、标签、摘要回退", () => {
  const doc = {
    format: "livingmemory", schema_version: 1, exported_at: "2026-01-01T00:00:00Z", memory_count: 2,
    memories: [
      {
        original_id: "mem_001", content: "主人第一次和我喝抹茶，说以后还要再来。", importance: 0.8,
        session_id: "sess_a", persona_id: "zibai", metadata: { topics: ["抹茶", "约定"], memory_type: "fact" },
        storage_created_at: "2026-05-01T08:00:00Z",
      },
      {
        original_id: "mem_002", content: "", importance: 8.5, session_id: "sess_b", persona_id: "xilian",
        source_messages: [{ role: "user", content: "今天下雨了" }, { role: "assistant", content: "记得带伞" }],
        storage_created_at: "2026-05-02T09:00:00Z",
      },
    ],
  };
  const parsed = parseMigrationFile("lm.json", Buffer.from(JSON.stringify(doc)));
  assert.equal(parsed.format, "livingmemory-json");
  assert.equal(parsed.memories.length, 2);
  const first = parsed.memories[0];
  assert.equal(first.sourceId, "mem_001");
  assert.equal(first.sourceSession, "sess_a");
  assert.equal(first.sourcePersona, "zibai");
  assert.equal(first.kind, "fact");
  assert.deepEqual(first.tags, ["抹茶", "约定"]);
  assert.equal(first.importance, 0.8);
  assert.equal(first.createdAt, "2026-05-01T08:00:00.000Z");
  const second = parsed.memories[1];
  assert.match(second.text, /用户：今天下雨了\n助手：记得带伞/);
  assert.equal(second.importance, 0.85);
});

test("通用 JSON：facts/notes/conversations/diary 与消息分组", () => {
  const doc = {
    facts: ["主人不吃香菜"],
    notes: { n1: "周末去书店" },
    conversations: [
      { title: "周末计划", session_id: "s9", messages: [{ role: "user", content: "周六去爬山吗" }, { role: "assistant", content: "好呀" }] },
    ],
    diary: [{ title: "日记一", content: "今天学会了做蛋糕。" }],
  };
  const parsed = parseMigrationFile("generic.json", Buffer.from(JSON.stringify(doc)));
  assert.equal(parsed.format, "json");
  assert.equal(parsed.memories.length, 4);
  assert.ok(parsed.memories.some((m) => m.kind === "dialogue" && /用户：周六去爬山吗/.test(m.text) && m.title === "周末计划"));
  assert.ok(parsed.memories.some((m) => m.kind === "fact" && m.text === "主人不吃香菜"));
  assert.ok(parsed.memories.some((m) => m.kind === "note" && m.text === "周末去书店"));
  assert.ok(parsed.memories.some((m) => m.kind === "diary" && m.text === "今天学会了做蛋糕。"));

  const arr = parseMigrationFile("arr.json", Buffer.from(JSON.stringify([{ content: "第一条" }, { text: "第二条", tags: ["a"] }])));
  assert.equal(arr.memories.length, 2);
  assert.deepEqual(arr.memories[1].tags, ["a"]);

  const single = parseMigrationFile("one.json", Buffer.from(JSON.stringify({ content: "单条记录", date: "2026-03-04" })));
  assert.equal(single.memories.length, 1);
  assert.equal(single.memories[0].occurredAt?.slice(0, 10), "2026-03-04");
});

test("JSONL：消息分组与逐行记忆", () => {
  const lines: string[] = [];
  for (let i = 0; i < 25; i++) lines.push(JSON.stringify({ role: i % 2 ? "assistant" : "user", content: `消息 ${i}` }));
  const grouped = parseMigrationFile("chat.jsonl", Buffer.from(lines.join("\n")));
  assert.equal(grouped.format, "jsonl");
  assert.equal(grouped.memories.length, 2);
  assert.equal(grouped.memories[0].kind, "dialogue");
  assert.match(grouped.memories[0].text, /消息 19/);
  assert.match(grouped.memories[1].text, /消息 24/);

  const perLine = parseMigrationFile("m.jsonl", Buffer.from([JSON.stringify({ content: "记忆一", tags: ["x"] }), JSON.stringify({ content: "记忆二" })].join("\n")));
  assert.equal(perLine.memories.length, 2);
  assert.equal(perLine.memories[1].text, "记忆二");

  assert.throws(() => parseMigrationFile("bad.jsonl", Buffer.from('{"content":"ok"}\nnot json')), /JSONL 第 2 行/);
});

test("Markdown 与纯文本：frontmatter、标题、分隔符与类型提示", () => {
  const md = `---
title: 旧日记
---
# 日记
今天去了海边，风很大。

---

## 偏好
主人喜欢喝无糖乌龙茶。

- 第一项
- 第二项
`;
  const parsed = parseMigrationFile("notes.md", Buffer.from(md));
  assert.equal(parsed.format, "markdown");
  assert.equal(parsed.memories.length, 3);
  assert.equal(parsed.memories[0].title, "日记");
  assert.equal(parsed.memories[0].kind, "diary");
  assert.equal(parsed.memories[1].title, "偏好");
  assert.equal(parsed.memories[1].kind, "fact");
  assert.match(parsed.memories[2].text, /第一项\n- 第二项/);
  assert.equal(parsed.memories[2].title, "偏好");

  const txt = parseMigrationFile("plain.txt", Buffer.from("第一段\n\n\n第二段"));
  assert.equal(txt.format, "text");
  assert.deepEqual(txt.memories.map((m) => m.text), ["第一段", "第二段"]);
});

test("解析错误与大小限制", () => {
  assert.throws(() => parseMigrationFile("empty.txt", Buffer.alloc(0)), /文件为空/);
  assert.throws(() => parseMigrationFile("big.txt", Buffer.alloc(MAX_FILE_BYTES + 1, 0x61)), /超过 4 MiB/);
  assert.throws(() => parseMigrationFile("bin.dat", Buffer.from([0x41, 0x00, 0x42])), /不支持二进制文件/);
  assert.throws(() => parseMigrationFile("bad.json", Buffer.from("{not json")), /JSON 解析失败/);
  assert.throws(() => parseMigrationFile("x.json", Buffer.from(JSON.stringify({ hello: 123 }))), /没有识别到记忆条目/);
  assert.equal(errorMessage(new Error("abc")), "abc");
});

/* ------------------------------ 档案 ------------------------------ */

test("迁忆档案：导入去重、检索、人格隔离、上下文注入与回滚", async () => {
  const { archive, saved } = makeArchive();
  const memories = [
    { text: "主人第一次和我喝抹茶，说以后还要再来。", kind: "fact", tags: ["抹茶"], importance: 0.9, occurredAt: "2026-05-01T08:00:00.000Z", sourcePersona: "兹白" },
    { text: "周末打算去书店买一本关于海洋的书。", kind: "note", tags: ["周末"], importance: 0.5, occurredAt: "2026-06-02T08:00:00.000Z", sourcePersona: "兹白" },
  ];
  const first = await archive.commitImport(memories, { ...BASE_META, personaId: "p1", personaName: "潮生" });
  assert.equal(first.created, true);
  assert.equal(first.added, 2);
  assert.equal(first.totalRecords, 2);
  assert.equal((await archive.stats()).records, 2);

  const dup = await archive.commitImport(memories, { ...BASE_META });
  assert.equal(dup.created, false);
  assert.equal(dup.added, 0);
  assert.equal(dup.skipped, 2);

  const unbound = await archive.commitImport([{ text: "公共旧记忆：喜欢下雨天。", kind: "memory", tags: [], importance: 0.4 }], { ...BASE_META, fileName: "public.json" });
  assert.equal(unbound.created, true);

  // 检索
  const found = await archive.search("抹茶");
  assert.equal(found.total, 1);
  assert.match(found.items[0].snippet, /抹茶/);
  assert.equal(found.items[0].bundle.personaName, "潮生");
  assert.equal((await archive.search("")).total, 3);

  // 人格过滤：绑定批次只有指定人格可见，无 query 时也只返回可见者
  const p1 = await archive.search("抹茶", { personaId: "p1" });
  assert.equal(p1.total, 1);
  const p2 = await archive.search("抹茶", { personaId: "p2" });
  assert.equal(p2.total, 0);
  const p2All = await archive.search("", { personaId: "p2" });
  assert.equal(p2All.total, 1);
  assert.match(p2All.items[0].record.text, /公共旧记忆/);
  const recordId = found.items[0].record.id;
  assert.ok(await archive.getRecord(recordId, "p1"));
  assert.equal(await archive.getRecord(recordId, "p2"), null);
  assert.ok(await archive.getRecord(recordId));

  // 上下文注入默认关闭
  assert.equal(await archive.contextFor({ text: "还记得抹茶吗", personaId: "p1" }), null);
  const settings = await archive.updateSettings({ contextInjection: true, maxSnippets: 1, maxChars: 240 });
  assert.deepEqual(settings, { contextInjection: true, maxSnippets: 1, maxChars: 240 });
  const injected = await archive.contextFor({ text: "还记得那次喝抹茶吗", personaId: "p1" });
  assert.ok(injected);
  assert.match(injected!, /迁忆·旧日记忆摘录/);
  assert.match(injected!, /抹茶/);
  assert.ok(Array.from(injected!).length <= 240);
  assert.equal(await archive.contextFor({ text: "还记得那次喝抹茶吗", personaId: "p2" }), null);
  assert.equal(await archive.contextFor({ text: "嗯", personaId: "p1" }), null);
  // 自然语言长句的说明性词语不应把话题词覆盖率稀释掉；无关长句仍不注入
  const longInjected = await archive.contextFor({ text: "不要调用任何工具，只根据背景资料回答：我下雨天喜欢做什么？", personaId: "p1" });
  assert.ok(longInjected);
  assert.match(longInjected!, /喜欢下雨天/);
  assert.equal(await archive.contextFor({ text: "请帮我整理一份今天的会议纪要，不用调用工具。", personaId: "p1" }), null);
  const controller = new AbortController();
  controller.abort();
  assert.equal(await archive.contextFor({ text: "还记得那次喝抹茶吗", personaId: "p1", signal: controller.signal }), null);

  // 设置 clamp
  const clamped = await archive.updateSettings({ maxSnippets: 99, maxChars: 10 });
  assert.equal(clamped.maxSnippets, 5);
  assert.equal(clamped.maxChars, 200);
  const clamped2 = await archive.updateSettings({ maxSnippets: 0, maxChars: 9999 });
  assert.equal(clamped2.maxSnippets, 1);
  assert.equal(clamped2.maxChars, 900);

  // 持久化：同一份存储重建实例可读到原数据
  const storage = {
    load: async () => structuredClone(saved()),
    save: async (data: unknown) => { (saved as any); },
  };
  const reopened = new MemoryArchive({ load: storage.load, save: async () => {} });
  assert.equal((await reopened.stats()).records, 3);
  assert.equal((await reopened.search("抹茶")).total, 1);

  // 回滚保护与回滚
  await assert.rejects(() => archive.removeBundle(first.bundle!.id, false), (e: any) => e instanceof ArchiveError && e.code === "invalid");
  await assert.rejects(() => archive.removeBundle("mb_not_exist", true), (e: any) => e instanceof ArchiveError && e.code === "not_found");
  const removed = await archive.removeBundle(first.bundle!.id, true);
  assert.equal(removed.removedRecords, 2);
  assert.equal(removed.totalRecords, 1);
  assert.equal((await archive.stats()).bundles, 1);
  assert.equal((await archive.search("抹茶")).total, 0);

  // 导出备份与备份重导入
  const backup = await archive.exportArchive();
  assert.equal(backup.format, "whalelife-memory-archive");
  assert.equal(backup.records.length, 1);
  const parsedBackup = parseMigrationFile("backup.json", Buffer.from(JSON.stringify(backup)));
  assert.equal(parsedBackup.format, "whalelife-archive");
  assert.equal(parsedBackup.memories.length, 1);
  const fresh = makeArchive().archive;
  const restored = await fresh.commitImport(parsedBackup.memories, { ...BASE_META, fileName: "backup.json" });
  assert.equal(restored.added, 1);
  assert.equal((await fresh.search("下雨天")).total, 1);
});

test("迁忆档案：数据修复、损坏条目跳过与 5000 条上限", async () => {
  const raw = {
    schemaVersion: 1, revision: 3,
    bundles: [
      { id: "bad", createdAt: "x" },
      { id: "mb_abc123", createdAt: "2026-01-01T00:00:00Z", sourceFormat: "test", sourceLabel: "来源", fileName: "a.txt", bytesHash: "", recordCount: 1, skippedCount: 0, warnings: ["注意"] },
    ],
    records: [
      { id: "bad", bundleId: "mb_abc123", text: "坏记录" },
      { id: "mr_abc123", bundleId: "mb_abc123", text: "有效记录", kind: "weird", tags: ["x", "x", 3], importance: 5, importedAt: "2026-01-01T00:00:00Z" },
    ],
    settings: { contextInjection: "yes", maxSnippets: 99, maxChars: 1 },
  };
  const normalized = normalizeArchive(raw);
  assert.equal(normalized.bundles.length, 1);
  assert.equal(normalized.records.length, 1);
  assert.equal(normalized.records[0].kind, "memory");
  assert.deepEqual(normalized.records[0].tags, ["x"]);
  assert.equal(normalized.records[0].importance, 1);
  assert.deepEqual(normalized.settings, { contextInjection: false, maxSnippets: 5, maxChars: 200 });

  const { archive } = makeArchive();
  const tooMany = Array.from({ length: MAX_RECORDS + 1 }, (_, i) => ({ text: `记录 ${i}`, kind: "memory" as const, tags: [], importance: 0.5 }));
  await assert.rejects(() => archive.commitImport(tooMany, BASE_META), (e: any) => e instanceof ArchiveError && e.code === "limit");
  assert.equal((await archive.stats()).records, 0);
});

/* ------------------------------ 模型工具 ------------------------------ */

test("模型工具：参数校验、人格隔离、全文、批次与确认回滚", async () => {
  const { archive } = makeArchive();
  const bundle = await archive.commitImport([
    { text: "旧记忆：主人喜欢在雨天听老歌。", kind: "memory", tags: ["雨天"], importance: 0.7, sourceSession: "s1", sourcePersona: "旧我" },
  ], { ...BASE_META, personaId: "p1", personaName: "潮生" });
  const registered: any[] = [];
  registerTools({ tools: { register: (t: any) => registered.push(t) } } as any, archive);
  assert.deepEqual(registered.map((t) => t.name), ["migrated_memory_search", "migrated_memory_get", "migrated_memory_bundles", "migrated_memory_forget"]);
  assert.deepEqual(registered.map((t) => t.danger), ["safe", "safe", "safe", "ask"]);
  for (const tool of registered) {
    assert.equal(tool.schema.type, "object");
    assert.equal(tool.schema.additionalProperties, false);
    assert.ok(tool.description.length > 10);
  }

  const search = registered[0];
  assert.equal((await search.run({ query: "" }, {})).error, "invalid");
  const hit = await search.run({ query: "雨天老歌" }, { personaId: "p1" });
  assert.equal(hit.ok, true);
  assert.equal(hit.count, 1);
  assert.equal(hit.hits[0].persona, "潮生");
  assert.equal((await search.run({ query: "雨天老歌" }, { personaId: "p2" })).count, 0);

  const get = registered[1];
  assert.equal((await get.run({ id: "" }, {})).error, "invalid");
  assert.equal((await get.run({ id: hit.hits[0].id }, { personaId: "p2" })).error, "not_found");
  const full = await get.run({ id: hit.hits[0].id }, { personaId: "p1" });
  assert.equal(full.ok, true);
  assert.match(full.record.text, /雨天听老歌/);
  assert.equal(full.record.persona, "潮生");

  const bundles = registered[2];
  const listed = await bundles.run({}, { personaId: "p1" });
  assert.equal(listed.ok, true);
  assert.equal(listed.bundles.length, 1);
  assert.equal(listed.bundles[0].records, 1);
  assert.equal(listed.bundles[0].personaName, "潮生");
  assert.equal((await bundles.run({}, { personaId: "p2" })).bundles.length, 0);

  const forget = registered[3];
  assert.equal((await forget.run({ bundleId: bundle.bundle!.id, confirm: false }, {})).error, "invalid");
  const forgot = await forget.run({ bundleId: bundle.bundle!.id, confirm: true }, {});
  assert.equal(forgot.ok, true);
  assert.equal(forgot.removedRecords, 1);
  assert.equal((await archive.stats()).records, 0);
});

/* ------------------------------ 插件入口装配 ------------------------------ */

function callApi(handler: any, body: unknown) {
  const payload = Buffer.from(JSON.stringify(body));
  const req = {
    method: "POST", headers: { "content-length": String(payload.length) },
    async *[Symbol.asyncIterator]() { yield payload; },
  };
  let status = 0;
  let text = "";
  const res: any = {
    writableEnded: false,
    get statusCode() { return status; },
    set statusCode(value: number) { status = value; },
    setHeader() {},
    end(data: any) { text = data ? String(data) : ""; res.writableEnded = true; },
  };
  return Promise.resolve(handler(req, res, { signal: new AbortController().signal })).then(() => ({ status, data: JSON.parse(text) }));
}

test("插件入口：装配工具、页面、API、人格适配器与上下文提供器", async () => {
  const { apply } = await import("../index.ts");
  const files = new Map<string, unknown>();
  const tools: any[] = [];
  const pages = new Map<string, any>();
  const apis = new Map<string, any>();
  const adapters: any[] = [];
  const providers: any[] = [];
  const logs: string[] = [];
  const ctx: any = {
    config: {
      read: async (name: string) => structuredClone(files.get(name) ?? {}),
      save: async (name: string, value: unknown) => { files.set(name, structuredClone(value)); },
    },
    logger: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
    tools: { register: (t: any) => tools.push(t) },
    web: {
      page: (path: string, handler: any, meta?: any) => pages.set(path, { handler, meta }),
      api: (path: string, handler: any) => apis.set(path, handler),
    },
    personas: {
      registerTransfer: (adapter: any) => { adapters.push(adapter); return () => {}; },
      list: () => [{ id: "p1", name: "潮生", model: "test-model" }],
    },
    sessions: {
      registerContextProvider: (fn: any) => { providers.push(fn); return () => {}; },
    },
  };
  await apply(ctx);
  assert.deepEqual(tools.map((t) => t.name), ["migrated_memory_search", "migrated_memory_get", "migrated_memory_bundles", "migrated_memory_forget"]);
  assert.ok(pages.get("/plugins/memory-migrator/")?.meta?.navigation === true);
  assert.ok(pages.get("/plugins/memory-migrator/")?.meta?.title === "迁忆");
  for (const file of ["app.js", "app.css"]) assert.ok(pages.has("/plugins/memory-migrator/" + file));
  assert.ok([...apis.keys()].every((p) => p.startsWith("/plugins/memory-migrator/api/")));
  for (const p of ["state", "preview", "cancel", "commit", "search", "record", "bundles/remove", "settings", "export"]) {
    assert.ok(apis.has("/plugins/memory-migrator/api/" + p), "missing api " + p);
  }
  assert.equal(adapters.length, 1);
  assert.equal(typeof adapters[0].parse, "function");
  assert.equal(typeof adapters[0].serialize, "function");
  assert.equal(typeof adapters[0].onImported, "function");
  assert.equal(providers.length, 1);

  // 通过真实 API handler 完成预览、导入、设置与上下文注入
  const doc = { format: "livingmemory", schema_version: 1, memories: [{ original_id: "m1", content: "主人喜欢喝抹茶。", importance: 0.7 }] };
  const preview = await callApi(apis.get("/plugins/memory-migrator/api/preview")!, {
    filename: "lm.json", data: "data:application/json;base64," + Buffer.from(JSON.stringify(doc)).toString("base64"),
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.preview.memoryCount, 1);
  const commit = await callApi(apis.get("/plugins/memory-migrator/api/commit")!, { previewId: preview.data.preview.previewId, personaId: "p1" });
  assert.equal(commit.status, 200);
  assert.equal(commit.data.result.added, 1);
  assert.equal(commit.data.bundles[0].personaId, "p1");

  assert.equal(await providers[0]({ sessionId: "s", personaId: "p1", channel: "qq", text: "还记得喝抹茶吗" }), null);
  const settings = await callApi(apis.get("/plugins/memory-migrator/api/settings")!, { contextInjection: true, maxSnippets: 2, maxChars: 300 });
  assert.equal(settings.status, 200);
  assert.equal(settings.data.settings.contextInjection, true);
  const injected = await providers[0]({ sessionId: "s", personaId: "p1", channel: "qq", text: "还记得喝抹茶吗" });
  assert.match(injected, /迁忆·旧日记忆摘录/);
  assert.match(injected, /抹茶/);
  assert.ok(Array.from(injected).length <= 300);
  assert.equal(await providers[0]({ sessionId: "s", personaId: "p2", channel: "qq", text: "还记得喝抹茶吗" }), null);
  assert.ok(files.has("archive.json"));

  // 人格适配器回调会记录最近导入时间；页面状态可读取
  await adapters[0].onImported();
  const state = await callApi(apis.get("/plugins/memory-migrator/api/state")!, {});
  assert.equal(state.status, 200);
  assert.ok(state.data.lastImportedAt && !Number.isNaN(Date.parse(state.data.lastImportedAt)));
  assert.equal(state.data.stats.records, 1);

  // 旧宿主缺少可选接口时仍能启用（只是跳过人格适配器/上下文注入）
  const legacyTools: any[] = [];
  const legacyLogs: string[] = [];
  await apply({
    config: { read: async () => ({}), save: async () => {} },
    logger: { info: (m: string) => legacyLogs.push(m), warn: (m: string) => legacyLogs.push(m) },
    tools: { register: (t: any) => legacyTools.push(t) },
    web: { page() {}, api() {} },
    personas: { list: () => [] },
    sessions: {},
  } as any);
  assert.equal(legacyTools.length, 4);
  assert.ok(legacyLogs.some((m) => /registerTransfer/.test(m)));
});