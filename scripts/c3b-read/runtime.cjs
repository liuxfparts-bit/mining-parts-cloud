'use strict';
// Reuse the frozen harness; extend explicit test boundaries only, never production code.
const fs=require('node:fs'),path=require('node:path');
const file=path.resolve(__dirname,'../../ci/db-bootstrap/rfq-runtime.cjs');
let source=fs.readFileSync(file,'utf8');
source=source.replace("const source = fs.readFileSync(path.join(root, 'src', file), 'utf8');",
 "let source = fs.readFileSync(path.join(root, 'src', file), 'utf8'); if(file === 'app/uploads/[...path]/route.ts') source += '\\nexport { canReadQuoteUpload };';");
source=source.replace("if (name === 'xlsx') return require('xlsx');", "if (['xlsx','exceljs','fs/promises','path'].includes(name)) return require(name); if(name === '@/lib/upload-root') return { uploadRoot: () => 'UNUSED_TEST_ROOT' }; if(name === '@/components/QuoteLifecycleActions') return { WithdrawQuoteButton:'WithdrawQuoteButton',AcceptQuoteButton:'AcceptQuoteButton' };");
const m={exports:{}};
new Function('require','__dirname','module',source)(require('node:module').createRequire(file),path.dirname(file),m);
module.exports=m.exports;
