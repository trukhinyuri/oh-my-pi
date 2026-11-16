import * as fs from "node:fs";
import "@babel/traverse";

const modules = Object.keys(require.cache)
	.filter(modulePath => modulePath.replaceAll("\\", "/").includes("/node_modules/@babel/"))
	.sort();
const bytes = modules.reduce((total, modulePath) => total + fs.statSync(modulePath).size, 0);

process.stdout.write(JSON.stringify({ modules: modules.length, bytes, paths: modules }));
