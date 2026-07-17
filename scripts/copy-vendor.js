// Copies the browser-ready builds of pdf.js and pdf-lib out of node_modules
// into vendor/, so the renderer can load them with plain <script> tags
// (no bundler, and no dependency on internet access at runtime).
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function copy(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  console.log(`copied ${path.relative(root, dest)}`);
}

const pdfjsRoot = path.join(root, 'node_modules', 'pdfjs-dist');
copy(path.join(pdfjsRoot, 'build', 'pdf.min.js'), path.join(root, 'vendor', 'pdfjs', 'pdf.min.js'));
copy(path.join(pdfjsRoot, 'build', 'pdf.worker.min.js'), path.join(root, 'vendor', 'pdfjs', 'pdf.worker.min.js'));

const pdfLibPath = path.join(root, 'node_modules', 'pdf-lib', 'dist', 'pdf-lib.min.js');
copy(pdfLibPath, path.join(root, 'vendor', 'pdf-lib', 'pdf-lib.min.js'));

console.log('vendor files ready.');
