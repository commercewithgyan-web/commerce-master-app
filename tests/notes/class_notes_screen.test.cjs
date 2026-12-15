// The live page opens class notes inside the app, with the old or the new backend. Synthetic data.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS: ' + name); }
  else { failed++; console.log('FAIL: ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
}
const root = path.join(__dirname, '..', '..');

(async () => {
  for (const page of ['index.html', 'frontend/index.html']) {
    const html = fs.readFileSync(path.join(root, page), 'utf8');
    const block = (html.match(/\/\/ CG_NOTES_VIEW_START([\s\S]*?)\/\/ CG_NOTES_VIEW_END/) || [])[1];
    check(page + ': has the class-note block', !!block);
    if (!block) continue;
    const calls = []; let opened = null;
    const window = { Telegram: { WebApp: { platform: 'android' } }, cgCallGas: async (a, p) => { calls.push([a, p]); return { name: 'n.pdf', mimeType: 'application/pdf', base64: 'QUI=' }; } };
    const ctx = {
      window, document: {}, Uint8Array, Blob, atob, URL: { createObjectURL: () => 'blob:x' },
      escHtml: (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';'),
      CGNoteViewer: { open: (_, o) => { opened = o; return { isOpen: () => true }; } },
    };
    vm.createContext(ctx);
    vm.runInContext(block, ctx);
    const newNote = ctx.cgNoteFromRow({ Date: '2026-12-01', Class: '11', Subject: 'Accountancy', Topic: 'BRS', Class_Notes_URL: '', Goodnotes_PDF_URL: '', Note_Ref: 'ab12' });
    const oldNote = ctx.cgNoteFromRow({ Topic: 'Old', Class_Notes_URL: 'https://drive.google.com/file/d/zz/view' });
    check(page + ': a note with no address is still listed', ctx.cgNoteHasFile(newNote));
    check(page + ': a row with neither is dropped', !ctx.cgNoteHasFile(ctx.cgNoteFromRow({ Topic: 'x' })));
    const a = ctx.cgNoteAction(newNote);
    check(page + ': the new backend gets an in-app button and no address', /cgOpenClassNote/.test(a) && /ab12/.test(a) && !/href|drive\.google/.test(a), a);
    check(page + ': the old backend keeps the working link', /href="https:\/\/drive\.google\.com/.test(ctx.cgNoteAction(oldNote)));
    window.cgOpenClassNote('ab12', 'BRS');
    check(page + ': the button opens the reader', opened && opened.title === 'BRS' && opened.platform === 'android');
    const file = opened && await opened.load();
    check(page + ': the reader asks the server for the file by reference', calls[0] && calls[0][0] === 'getClassNoteFile' && calls[0][1].noteRef === 'ab12' && file.bytes.length === 2, calls);
    check(page + ': the reader script is loaded', /<script src="(\.\.\/)?note_viewer\.js"><\/script>/.test(html));
  }
  for (const f of ['note_viewer.js', 'vendor/pdf.min.js', 'vendor/pdf.worker.min.js', 'vendor/PDFJS_LICENSE.txt']) check(f + ' is published', fs.existsSync(path.join(root, f)));
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
