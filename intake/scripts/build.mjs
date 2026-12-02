import {mkdir,readFile,writeFile} from "node:fs/promises";

const file=name=>new URL("../"+name,import.meta.url);
const text=name=>readFile(file(name),"utf8");
const [worker,page,css,client,materials]=await Promise.all([
  text("worker/index.js"),text("site/index.html"),text("site/style.css"),text("site/intake.js"),text("site/materials.json"),
]);
const embedded=Object.entries({page,css,client,catalog:JSON.parse(materials)})
  .map(([key,value])=>"const "+key+" = "+JSON.stringify(value)+";").join("\n");
await mkdir(file("dist/server/"),{recursive:true});
await writeFile(file("dist/server/index.js"),worker.replace("// EMBED SITE ASSETS",()=>embedded));
