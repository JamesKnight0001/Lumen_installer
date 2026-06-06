// Copies non-TS renderer assets (HTML, CSS) into the compiled app/ dir.
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const srcRenderer = path.join(root, 'src', 'renderer');
const outRenderer = path.join(root, 'app', 'renderer');

fs.mkdirSync(outRenderer, { recursive: true });
for (const file of ['index.html', 'styles.css']) {
  fs.copyFileSync(path.join(srcRenderer, file), path.join(outRenderer, file));
  console.log(`copied ${file}`);
}
