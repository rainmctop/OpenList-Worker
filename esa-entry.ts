/**
 * 阿里云 ESA (边缘安全加速) 边缘函数入口适配文件 - [纯后端分离版]
 * 
 * 修改说明:
 * 1. 移除了对 dist/index.html 的硬编码导入。
 * 2. 移除了 setSpaFallbackHtml 调用，不再托管前端 SPA 壳。
 * 3. 非 /api 请求将返回 404 或 JSON 提示，引导用户访问独立的前端域名。
 * 4. 保留了完整的 KV 缓存、CORS 处理和 Hono 路由逻辑。
 */

declare const EdgeKV: any;
// ✅ 只导入后端 app，不再导入 setSpaFallbackHtml
import app from "./src/backend/index";
// ❌ 已移除: import INDEX_HTML from "./dist/index.html";

import { KV_HEALTH_PROBE_KEY } from "./src/backend/internal/model/store/config";

// ... (KV 探测逻辑保持不变) ...
function detectEdgeKVCtor(): any {
  const candidates: any[] = [];
  const g = globalThis as any;
  if (g.EdgeKV) candidates.push(g.EdgeKV);
  if (g.edgeKV) candidates.push(g.edgeKV);
  try {
    const s = (typeof self !== "undefined" ? self : null) as any;
    if (s && s !== g && s.EdgeKV) candidates.push(s.EdgeKV);
  } catch { /* ignore */ }
  try {
    if (typeof EdgeKV !== "undefined") candidates.push(EdgeKV);
  } catch { /* ReferenceError */ }
  return candidates[0] || null;
}

const MODULE_LEVEL_EDGE_KV = detectEdgeKVCtor();

function getEdgeKVCtorAtRequestTime(): any {
  if (MODULE_LEVEL_EDGE_KV) return MODULE_LEVEL_EDGE_KV;
  const g = globalThis as any;
  if (g.EdgeKV) return g.EdgeKV;
  if (g.edgeKV) return g.edgeKV;
  return null;
}

// ... (模块级 KV 缓存逻辑保持不变) ...
const MODULE_KV_CACHE_TTL_MS = 60_000;
const moduleKvCache = new Map<string, { value: string | null; timestamp: number }>();

function getModuleKvCache(key: string): string | null | undefined {
  const entry = moduleKvCache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.timestamp > MODULE_KV_CACHE_TTL_MS) {
    moduleKvCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function setModuleKvCache(key: string, value: string | null): void {
  moduleKvCache.set(key, { value, timestamp: Date.now() });
}

function deleteModuleKvCache(key: string): void {
  moduleKvCache.delete(key);
}

// ... (KV 包装逻辑保持不变) ...
function wrapEsaEdgeKV(
  edgeKv: any,
  cache: Map<string, string | null> | undefined,
  healthProbe?: { ok: boolean; error: string | null },
) {
  return {
    async healthCheck(): Promise<void> {
      if (!healthProbe) {
        await edgeKv.get(KV_HEALTH_PROBE_KEY);
        return;
      }
      if (!healthProbe.ok) {
        throw new Error(healthProbe.error || "ESA EdgeKV health probe failed");
      }
    },
    async get(key: string, _type?: string): Promise<string | null> {
      if (cache && cache.has(key)) {
        return cache.get(key) as string | null;
      }
      const moduleCached = getModuleKvCache(key);
      if (moduleCached !== undefined) {
        if (cache) cache.set(key, moduleCached);
        return moduleCached;
      }
      try {
        let val = await edgeKv.get(key);
        if (val != null && typeof val !== "string") {
          if (typeof val.text === "function") val = await val.text();
          else if (typeof val.toString === "function") val = val.toString();
        }
        const result = val ?? null;
        if (cache) cache.set(key, result);
        setModuleKvCache(key, result);
        return result;
      } catch (e) {
        console.error(`[ESA/KV] get failed key=${key}:`, e);
        if (cache) cache.set(key, null);
        setModuleKvCache(key, null);
        return null;
      }
    },
    async put(key: string, value: string): Promise<void> {
      try {
        await edgeKv.put(key, value);
        if (cache) cache.set(key, value);
        setModuleKvCache(key, value);
      } catch (e: any) {
        console.error(`[ESA/KV] put failed key=${key}:`, e?.message || e);
        throw e;
      }
    },
    async delete(key: string): Promise<void> {
      try {
        await edgeKv.delete(key);
      } catch {}
      if (cache) cache.delete(key);
      deleteModuleKvCache(key);
    },
  };
}

export default {
  async fetch(request: Request, context: any, env: any) {
    const url = new URL(request.url);
    const isApiRequest = url.pathname.startsWith("/api");
    const reqId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    
    // 每次请求创建独立的 KV 缓存
    const kvCache = new Map<string, string | null>();

    if (isApiRequest) {
      const envKeys = env ? Object.keys(env) : [];
      console.log(
        `[ESA/req:${reqId}] ${request.method} ${url.pathname}, env keys=[${envKeys.join(",")}]`
      );
    }

    const edgeKvCtor = getEdgeKVCtorAtRequestTime();
    
    // 初始化 KV
    if (env && typeof env !== "undefined") {
      const namespace = env.KV_NAMESPACE || "openlist";
      if (edgeKvCtor) {
        try {
          const edgeKv = new edgeKvCtor({ namespace });
          let kvTestOk = false;
          let kvTestErr: string | null = null;
          try {
            await edgeKv.get(KV_HEALTH_PROBE_KEY);
            kvTestOk = true;
          } catch (e: any) {
            kvTestErr = e?.message || String(e);
          }
          
          const wrappedKv = wrapEsaEdgeKV(edgeKv, kvCache, { ok: kvTestOk, error: kvTestErr });
          
          try {
            env.KV = wrappedKv;
          } catch (e) {
            console.warn(`[ESA/req:${reqId}] env.KV assign failed:`, e);
          }
          (globalThis as any).KV = wrappedKv;

          if (isApiRequest) {
            console.log(
              `[ESA/req:${reqId}] EdgeKV initialized namespace=${namespace}, probe=${kvTestOk ? "ok" : "FAIL"}, JWT_SECRET set=${!!env.JWT_SECRET}`
            );
          }
        } catch (e: any) {
          console.error(`[ESA/req:${reqId}] EdgeKV init FAILED:`, e?.message || e);
        }
      }
    }

    // 调用 Hono 应用
    const response = await app.fetch(request, env, context);

    // 【关键】对所有 /api/ GET 请求强制 no-cache，防止 CDN 缓存动态数据
    if (request.method === "GET" && isApiRequest) {
      const newHeaders = new Headers(response.headers);
      newHeaders.set("Cache-Control", "no-cache, no-store, must-revalidate");
      newHeaders.set("Pragma", "no-cache");
      newHeaders.set("Expires", "0");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: newHeaders,
      });
    }

    // 【分离部署关键逻辑】
    // 如果不是 API 请求 (如访问根路径 /)，且 Hono 返回 404，则返回友好的 JSON 提示
    // 因为前端已经部署在 Netlify 上了，这里不需要返回 HTML
    if (!isApiRequest && response.status === 404) {
      return new Response(
        JSON.stringify({
          message: "OpenList Backend API Only.",
          hint: "Please visit the frontend deployed on Netlify.",
          docs: "https://doc.oplist.org",
        }),
        {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    return response;
  },
};
