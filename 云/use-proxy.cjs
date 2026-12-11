// 云端代理引导补丁：给 Node 原生 https.get / https.request 注入 HTTPS_PROXY
// 用法（每日自动化，见 云/云端自动化脚本.md）：
//   1) cp 云/use-proxy.cjs /workspace/proxylib/
//   2) cd /workspace/proxylib && npm i https-proxy-agent --no-audit --no-fund
//   3) NODE_OPTIONS="--require /app/mcp_proxy_bootstrap/preload.cjs --require /workspace/proxylib/use-proxy.cjs" TZ=Asia/Shanghai node _盘中引擎.mjs --navfull
//
// 注意：https-proxy-agent@>=7 为 ESM-only（package.json "type":"module"）。
// 旧写法 require('/workspace/proxylib/node_modules/https-proxy-agent') 会因缺少 main 字段报
//   Cannot find module
// 必须用裸 require('https-proxy-agent')（Node>=22.12 支持 require(ESM)）。本文件位于 /workspace/proxylib，
// 裸 require 会正确解析该目录下的 node_modules 与 package.json exports。

const https = require('https');

let HttpsProxyAgent;
try {
  const mod = require('https-proxy-agent');
  HttpsProxyAgent = mod.HttpsProxyAgent || mod;
} catch (e) {
  console.error('[use-proxy] https-proxy-agent 未安装:', e.message);
  return;
}

const proxy =
  process.env.HTTPS_PROXY ||
  process.env.https_proxy ||
  process.env.HTTP_PROXY ||
  process.env.http_proxy;

if (!proxy) return;

const agent = new HttpsProxyAgent(proxy);

const wrap = (orig) => function (...args) {
  const [a, b, c] = args;
  // 支持 (url, opts, cb) 与 (opts, cb) 两种签名
  if (typeof a === 'string' || a instanceof URL) {
    const opts = typeof b === 'object' && b !== null ? { ...b } : {};
    if (!opts.agent) opts.agent = agent;
    return typeof b === 'object' && b !== null
      ? orig.call(this, a, opts, c)
      : orig.call(this, a, opts, b);
  }
  const opts = { ...a };
  if (!opts.agent) opts.agent = agent;
  return orig.call(this, opts, b);
};

https.get = wrap(https.get);
https.request = wrap(https.request);

if (process.env.MCP_PROXY_DEBUG) {
  console.error('[use-proxy] https native agent injected via', proxy);
}
