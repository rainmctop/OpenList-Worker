import esbuild from "esbuild"
import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Node 内置模块列表（裸模块名，无 node: 前缀）。
 *
 * 部分驱动（mopan / 189pc / proton_drive 等）与依赖（otplib / qrcode / sha256 /
 * pngjs）使用 `require('crypto')` 或 `import ... from "crypto"` 这类裸模块名
 * 引用 Node 内置模块，而 esbuild 的 external 通配符 `node:*` 只能匹配带
 * `node:` 前缀的引用，无法覆盖裸模块名。
 *
 * dist-server 与 esa-entry 产物由 Node 运行时消费（start 脚本 / Node 云函数 /
 * 阿里云 ESA），这些内置模块应在运行时解析，故在此显式 external。
 */
const NODE_BUILTINS = [
  "assert",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "dns",
  "domain",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "repl",
  "stream",
  "string_decoder",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "worker_threads",
  "zlib",
]

/**
 * 边缘与 Serverless 构建专用插件：把 sftp / ftp 驱动及 ssh2 相关依赖替换为空模块。
 *
 * 原因：sftp 驱动依赖 ssh2（需 crypto/net/http/https/tls 等 Node 内置模块以及 cpufeatures.node / sshcrypto.node 原生二进制），
 * ftp 驱动依赖 node:net / iconv-lite。
 * EdgeOne / ESA / Cloudflare Workers 等平台部署时会对其云函数进行二次打包，
 * 由于平台打包器未配置针对原生 ".node" 二进制文件的 loader，一旦引用了 ssh2 / cpu-features 就会直接抛出错误。
 *
 * 此插件在打包阶段把 sftp/ftp 驱动及 ssh2 模块替换为空壳桩模块，确保产物完全不包含对原生 .node 文件的间接依赖。
 */
const emptyNodeDriverPlugin = {
  name: "empty-node-driver",
  setup(build) {
    // 匹配所有导入 sftp / ftp 驱动的路径
    build.onResolve({ filter: /drivers[\\/](sftp|ftp)([\\/].*)?$/ }, (args) => {
      return { path: args.path, namespace: "empty-node-driver" }
    })
    // 拦截直接引用 ssh2 / cpu-features / iconv-lite / mysql2
    build.onResolve({ filter: /^(ssh2|cpu-features|iconv-lite)(\/.*)?$/ }, (args) => {
      return { path: args.path, namespace: "empty-node-driver" }
    })
    build.onResolve({ filter: /^mysql2(\/.*)?$/ }, (args) => {
      return { path: args.path, namespace: "empty-node-driver" }
    })
    build.onLoad(
      { filter: /.*/, namespace: "empty-node-driver" },
      () => {
        return {
          contents: `
// Empty stub for Edge/CloudFunction build — Node-only drivers (sftp/ftp/ssh2/mysql2) are not available in edge/serverless isolates.
export const SFTPDriver = class { constructor() { throw new Error("[Edge/Serverless] SFTP driver requires full Node.js runtime"); } };
export const normalizeSFTPAddition = (v) => v;
export const FTPDriver = class { constructor() { throw new Error("[Edge/Serverless] FTP driver requires full Node.js runtime"); } };
export const SFTPClient = class { constructor() { throw new Error("[Edge/Serverless] SFTP client requires full Node.js runtime"); } };
export const parseAddress = () => ({ host: "127.0.0.1", port: 22 });
export const Client = class { constructor() { throw new Error("[Edge/Serverless] ssh2 is not available in edge/serverless runtime"); } };
export const createPool = () => { throw new Error("[Edge/Serverless] mysql2 is not available in edge/serverless runtime"); };
export default {};
`,
          loader: "js",
        }
      },
    )
  },
}

/**
 * ESA 边缘运行时 Node 内置模块 shim 插件
 * 拦截 Node 内置模块引用（裸模块名和 node: 前缀），替换为空壳实现或保持 external
 */
const nodeShimPlugin = {
  name: "node-shim",
  setup(build) {
    // 对于 ESA，我们通常希望将 Node 内置模块标记为 external，让运行时处理
    // 如果特定环境需要 shim，可以在这里添加 onLoad 逻辑
    // 当前策略：保持 external，依靠 ESA 运行时的兼容性或入口文件的适配
    const nodeModules = ["crypto", "buffer", "util", "stream", "zlib", "module", "fs", "path"]
    
    const bareFilter = new RegExp(`^(${nodeModules.join("|")})$`)
    build.onResolve({ filter: bareFilter }, (args) => {
      return { path: args.path, external: true }
    })
    
    const nodeFilter = new RegExp(`^node:(${nodeModules.join("|")})$`)
    build.onResolve({ filter: nodeFilter }, (args) => {
      return { path: args.path, external: true }
    })
  },
}

async function build() {
  // 1. 构建通用 Serverless 入口 (dist-server/api/[...route].js)
  // 用于 Node.js 容器、Vercel、EdgeOne Node Functions 等
  await esbuild.build({
    entryPoints: ["api/[...route].ts"],
    bundle: true,
    platform: "neutral",
    outfile: "dist-server/api/[...route].js",
    minify: true,
    format: "esm",
    mainFields: ["module", "main"],
    external: [
      "ssh2",
      "cpu-features",
      "iconv-lite",
      "mysql2",
      "node:*",
      ...NODE_BUILTINS,
    ],
    loader: { ".node": "empty" },
    plugins: [emptyNodeDriverPlugin],
  })

  // 2. 构建 EdgeOne Makers Node 云函数入口 (cloud-functions/[[default]].js)
  // 注意：此部分仍保留 HTML loader 以防 EdgeOne 一体化部署需求，
  // 但如果你的 ESA 部署完全不需要前端，可以注释掉下面这整个块以加速构建。
  // 为了兼容性，暂时保留，但它不会影响到 ESA 的独立构建块。
  try {
    if (fs.existsSync("api/_makers.ts")) {
      await esbuild.build({
        entryPoints: ["api/_makers.ts"],
        bundle: true,
        platform: "node",
        target: "node22",
        outfile: "cloud-functions/[[default]].js",
        minify: true,
        format: "esm",
        external: ["ssh2", "cpu-features", "iconv-lite", "mysql2"],
        // 仅在 _makers 构建中保留 html loader，因为它可能是一体化部署
        loader: { ".html": "text", ".node": "empty" },
        plugins: [emptyNodeDriverPlugin],
      })

      // 复制到 node-functions 目录以兼容不同版本的 EdgeOne CLI
      fs.mkdirSync("node-functions", { recursive: true })
      fs.copyFileSync(
        "cloud-functions/[[default]].js",
        "node-functions/[[default]].js",
      )
    }
  } catch (e) {
    console.warn("Skipping EdgeOne Makers build (api/_makers.ts not found or failed):", e.message)
  }

  // 3. 构建阿里云 ESA 边缘函数入口 (dist/esa-entry.js)
  // 【关键修改】：移除了 .html loader 和 normalizeHtmlEolPlugin，彻底切断对前端资源的依赖
  if (fs.existsSync("esa-entry.ts")) {
    await esbuild.build({
      entryPoints: ["esa-entry.ts"],
      bundle: true,
      platform: "browser", // ESA 边缘运行时更接近浏览器环境
      outfile: "dist/esa-entry.js",
      minify: true,
      format: "esm",
      mainFields: ["browser", "module", "main"],
      conditions: ["browser"],
      external: [
        "ssh2",
        "cpu-features",
        "iconv-lite",
        "mysql2",
        ...NODE_BUILTINS, // 确保 Node 内置模块被 external
      ],
      loader: { 
        ".node": "empty" 
        // 移除了 ".html": "text"
      },
      plugins: [emptyNodeDriverPlugin, nodeShimPlugin],
      // 移除了 normalizeHtmlEolPlugin
    })
    console.log("✓ ESA entry built -> dist/esa-entry.js (Backend Only)")
  } else {
    console.log("ℹ ESA entry (esa-entry.ts) not found, skipping ESA build.")
  }

  console.log(
    "✓ Edge build complete -> dist-server/api/[...route].js",
  )
}

build().catch((err) => {
  console.error(err)
  process.exit(1)
})
