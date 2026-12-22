// 包统一入口：导出两个 Magpie / OpenCode 供应商插件与测试用内部工具。

import * as common from "./common.mjs";
import * as zhipuConstants from "./zhipu/constants.mjs";
import * as zhipuModels from "./zhipu/models.mjs";
import * as zhipuGateway from "./zhipu/gateway.mjs";
import * as zhipuQuota from "./zhipu/quota.mjs";
import * as zhipuPlugin from "./zhipu/plugin.mjs";

import * as qingyanConstants from "./qingyan/constants.mjs";
import * as qingyanSign from "./qingyan/sign.mjs";
import * as qingyanCookies from "./qingyan/cookies.mjs";
import * as qingyanHttp from "./qingyan/http.mjs";
import * as qingyanAuth from "./qingyan/auth.mjs";
import * as qingyanModels from "./qingyan/models.mjs";
import * as qingyanPrompt from "./qingyan/prompt.mjs";
import * as qingyanStream from "./qingyan/stream.mjs";
import * as qingyanChat from "./qingyan/chat.mjs";
import * as qingyanBrowser from "./qingyan/browser.mjs";
import * as qingyanPlugin from "./qingyan/plugin.mjs";

export const ZhipuPlugin = zhipuPlugin.ZhipuPlugin;
export const ZhipuQingyanPlugin = qingyanPlugin.ZhipuQingyanPlugin;

export const _internal = {
  ID: zhipuConstants.ID,
  NAME: zhipuConstants.NAME,
  BASE: zhipuConstants.BASE,
  CONSOLE_BASE: zhipuConstants.CONSOLE_BASE,
  NPM: zhipuConstants.NPM,
  WEBSITE: zhipuConstants.WEBSITE,
  KEYS_URL: zhipuConstants.KEYS_URL,
  DEFAULT_MODEL: zhipuConstants.DEFAULT_MODEL,
  MODEL_SPECS: zhipuConstants.MODEL_SPECS,
  createPlugin: zhipuPlugin.createPlugin,
  ZhipuPlugin,
  normalizeZhipuOptions: zhipuPlugin.normalizeZhipuOptions,
  resolveZhipuOptions: zhipuPlugin.resolveZhipuOptions,
  modelCatalog: zhipuModels.modelCatalog,
  modelConfig: zhipuModels.modelConfig,
  providerModel: zhipuModels.providerModel,
  specForModel: zhipuModels.specForModel,
  canonicalModelID: zhipuModels.canonicalModelID,
  mapRequestBody: zhipuModels.mapRequestBody,
  applyReasoning: zhipuModels.applyReasoning,
  normalizeThinking: zhipuModels.normalizeThinking,
  resolveTargetURL: zhipuGateway.resolveTargetURL,
  endpointSuffix: zhipuGateway.endpointSuffix,
  isChatCompletionsURL: zhipuGateway.isChatCompletionsURL,
  classifySignIn: zhipuGateway.classifySignIn,
  handleResponse: zhipuGateway.handleResponse,
  keyOf: zhipuPlugin.keyOf,
  extractApiKey: zhipuPlugin.extractApiKey,
  apiKeyProblem: zhipuPlugin.apiKeyProblem,
  baseURLOf: zhipuPlugin.baseURLOf,
  consoleURLOf: zhipuPlugin.consoleURLOf,
  validateApiKey: zhipuPlugin.validateApiKey,
  parseWalletReport: zhipuQuota.parseWalletReport,
  parseQuotaLimit: zhipuQuota.parseQuotaLimit,
  usageFromZhipu: zhipuQuota.usageFromZhipu,
  readZhipuUsage: zhipuQuota.readZhipuUsage,
  deriveConsoleBase: zhipuQuota.deriveConsoleBase,
  ...common,
};

export const _qingyan = {
  ...qingyanConstants,
  ...qingyanSign,
  ...qingyanCookies,
  ...qingyanHttp,
  ...qingyanAuth,
  ...qingyanModels,
  ...qingyanPrompt,
  ...qingyanStream,
  ...qingyanChat,
  ...qingyanBrowser,
  normalizeQingyanOptions: qingyanPlugin.normalizeQingyanOptions,
  resolveQingyanOptions: qingyanPlugin.resolveQingyanOptions,
  createPlugin: qingyanPlugin.createPlugin,
  ZhipuQingyanPlugin,
};
