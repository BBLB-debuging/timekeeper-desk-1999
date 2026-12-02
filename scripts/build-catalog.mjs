// Publish only target IDs and display fields needed by the public order form.
import {writeFile} from "node:fs/promises";
import {createRequire} from "node:module";
const require=createRequire(import.meta.url);
const {targets}=require("../office/dist/assets/materials.js");
const rows=targets.filter(row=>row.kind!=="analysis").map(({id,material,label})=>({id,material,label}));
await writeFile(new URL("../intake/site/materials.json",import.meta.url),JSON.stringify(rows,null,2)+"\n","utf8");
