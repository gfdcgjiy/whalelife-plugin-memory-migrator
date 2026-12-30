/**
 * 迁忆 memory-migrator
 * 把其他 Agent 框架的人格与长期记忆迁入 WhaleLife：
 * - 人格：通过宿主 ctx.personas.registerTransfer 的受控导入/导出（只创建新人格，不覆盖旧人格）。
 * - 记忆：解析 SillyTavern 角色卡（PNG/V2/V3 JSON）、LivingMemory 导出 JSON、迁忆备份、
 *   通用 JSON/JSONL、Markdown/TXT，整理进本插件自己的本地长期档案 data/archive.json。
 * - 检索：提供按需检索工具，以及默认关闭、可在页面开启的轻量上下文检索注入。
 * - 回滚：按批次回滚；也可在页面导出完整备份。
 */

import type { Context } from "../../core/context.ts";
import { MemoryArchive, type ArchiveStorage } from "./lib/archive.ts";
import { registerTools } from "./lib/tools.ts";
import { registerWeb } from "./lib/web.ts";
import { createTransferAdapter } from "./lib/transfer.ts";

export async function apply(ctx: Context): Promise<void> {
  const storage: ArchiveStorage = {
    load: () => ctx.config.read<unknown>("archive.json").catch(() => ({})),
    save: (data) => ctx.config.save("archive.json", data),
  };
  const archive = new MemoryArchive(storage, (message, extra) => ctx.logger.warn(message, extra));

  registerTools(ctx, archive);
  registerWeb(ctx, archive);

  let personaTransfer = false;
  if (typeof ctx.personas?.registerTransfer === "function") {
    try {
      ctx.personas.registerTransfer(createTransferAdapter({
        onImported: async () => {
          await ctx.config.save("transfer.json", { lastImportedAt: new Date().toISOString() }).catch((error) => {
            ctx.logger.warn("迁忆记录人格导入时间失败", { error: error instanceof Error ? error.message : String(error) });
          });
          ctx.logger.info("迁忆：检测到宿主已创建导入人格");
        },
      }));
      personaTransfer = true;
    } catch (error) {
      ctx.logger.warn("迁忆注册人格导入导出失败", { error: error instanceof Error ? error.message : String(error) });
    }
  } else {
    ctx.logger.warn("当前宿主不支持人格导入导出（ctx.personas.registerTransfer），迁忆仍可导入与检索记忆");
  }

  let contextInjection = false;
  if (typeof ctx.sessions?.registerContextProvider === "function") {
    ctx.sessions.registerContextProvider(async ({ text, personaId, signal }) => {
      try {
        if (signal?.aborted) return null;
        return await archive.contextFor({ text, personaId, signal });
      } catch (error) {
        ctx.logger.warn("迁忆上下文注入失败，本轮跳过", { error: error instanceof Error ? error.message : String(error) });
        return null;
      }
    });
    contextInjection = true;
  }

  void archive.ensureLoaded().catch((error) => {
    ctx.logger.warn("迁忆档案预加载失败", { error: error instanceof Error ? error.message : String(error) });
  });
  ctx.logger.info("迁忆已启用", { personaTransfer, contextInjection });
}