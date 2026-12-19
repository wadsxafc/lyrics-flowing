'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {parseLrc} = require('../backend/lyrics');
const root = path.join(__dirname,'..');
const read = file => fs.readFileSync(path.join(root,file),'utf8');
function makePreview() {
  const lines = parseLrc(read('assets/demo/long-line.lrc'), {durationMs:40000}).lines;
  const data = JSON.stringify({lines,durationMs:40000,coverDataUrl:'data:image/jpeg;base64,'+
    fs.readFileSync(path.join(root,'assets/demo/cover.jpg')).toString('base64')}).replaceAll('<','\\u003c');
  const scripts = ['tools/preview/controls.js','src/lyric-layout.js','src/renderer.js'].map(read);
  const hashes = scripts.map(script=>"'sha256-"+createHash('sha256').update(script).digest('base64')+"'");
  const html = read('src/index.html')
    .replace("img-src 'self' data:","img-src data:")
    .replace("script-src 'self'","script-src "+hashes.join(' '))
    .replace('<title>浮词</title>','<title>浮词 · 留一盏灯（离线视觉预览）</title>')
    .replace('<link rel="stylesheet" href="styles.css" />','<style>'+read('src/styles.css')+'\n'+read('tools/preview/controls.css')+'</style>')
    .replace(/\s*<script src="lyric-layout.js"><\/script>\s*<script src="renderer.js"><\/script>/,
      ()=>read('tools/preview/controls.html')+'\n<script id="demo-data" type="application/json">'+data+'</script>\n'+
      scripts.map(s=>'<script>'+s+'</script>').join('\n'));
  return html.replace('<html lang=', '<!--\nSource: https://github.com/wadsxafc/lyrics-flowing\n' + read('LICENSE') + '\n-->\n<html lang=');
}
if(require.main===module) {
  const out=path.resolve(process.argv[2]||path.join(root,'dist','floating-lyrics-preview.html'));
  fs.mkdirSync(path.dirname(out),{recursive:true});
  fs.writeFileSync(out,makePreview());
  console.log(out);
}
module.exports={makePreview};
