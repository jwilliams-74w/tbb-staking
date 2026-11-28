// TBB DLMM Bot — Meteora DLMM SDK loader shim
//
// The SDK's ESM build (dist/index.mjs) has a broken directory import
// (`@coral-xyz/anchor/dist/cjs/utils/bytes` without /index.js) that crashes
// under Node ESM resolution. The CJS build (dist/index.js) is fine, so we
// load it via createRequire and re-export. Remove this shim once the SDK
// fixes its ESM output.

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(pathToFileURL(__dirname + "/").href);
const DLMM = require("@meteora-ag/dlmm");

export default DLMM;
export const StrategyType = DLMM.StrategyType;
export const PairType = DLMM.PairType;
