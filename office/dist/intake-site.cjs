"use strict";
const fs = require("node:fs");
const path = require("node:path");
const readerName = "intake-reader-selfhosted-v1.json";

function httpsOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || !/^[a-z0-9.-]+$/.test(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("请输入附属站的 HTTPS 根地址。");
  }
  return url.origin;
}

function readOrigin() {
  if (!process.env.LOCALAPPDATA) return "";
  const file = path.join(process.env.LOCALAPPDATA,"TimekeeperOffice",readerName);
  let pair;
  try {
    pair=JSON.parse(fs.readFileSync(file,"utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw new Error("本机附属站配对记录无法读取。");
  }
  if (pair.version !== 1) throw new Error("本机附属站配对版本无效。");
  return httpsOrigin(pair.site);
}

module.exports={site:readOrigin(),readerName,httpsOrigin};
