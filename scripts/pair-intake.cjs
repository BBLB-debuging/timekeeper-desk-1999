"use strict";
const {createHash,randomBytes}=require("node:crypto");
const fs=require("node:fs");
const path=require("node:path");
const {windowsVault}=require("../office/dist/mumu-schedule.cjs");
const {readerName,httpsOrigin}=require("../office/dist/intake-site.cjs");

function run() {
  if (process.platform!=="win32" || !process.env.LOCALAPPDATA || process.argv.length!==3)
    throw new Error("请在 Windows 上执行 node scripts/pair-intake.cjs https://你的附属站域名");
  const site=httpsOrigin(process.argv[2]);
  const dir=path.join(process.env.LOCALAPPDATA,"TimekeeperOffice");
  const file=path.join(dir,readerName);
  fs.mkdirSync(dir,{recursive:true});
  if (!fs.existsSync(file)) {
    const reader=randomBytes(32).toString("hex");
    fs.writeFileSync(file,JSON.stringify({version:1,site,cipher:windowsVault.seal({reader,site})}),
      {flag:"wx",mode:0o600,flush:true});
  }
  const saved=JSON.parse(fs.readFileSync(file,"utf8"));
  if (saved.version!==1 || saved.site!==site) throw new Error("本机已配对其他站点。请先确认原站委托并备份配对记录。");
  const {reader,site:sealedSite}=windowsVault.open(saved.cipher);
  if (!/^[0-9a-f]{64}$/.test(reader) || sealedSite!==site) throw new Error("本机收件配对校验失败。");
  console.log(createHash("sha256").update(reader).digest("hex"));
}
try {run();} catch (error) {console.error(error.message); process.exitCode=1;}
